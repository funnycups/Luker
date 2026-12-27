/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';

import {
    createWorkbenchRegistry,
    registerWorkspace,
    registerAskProvider,
    registerSuggestRuleProvider,
    open as openWorkbench,
    setOpenHandler,
    getWorkspaces,
    getAskProviders,
    getSuggestRuleProviders,
    subscribe as subscribeRegistry,
} from '../../public/scripts/extensions/workbench/registry.js';
import { mountWorkbench } from '../../public/scripts/extensions/workbench/app.js';
import { activate, deactivate } from '../../public/scripts/extensions/workbench/index.js';
import { ZH_CN as WB_ZH_CN, ZH_TW as WB_ZH_TW } from '../../public/scripts/extensions/workbench/i18n.js';
import { segmented } from '../../public/scripts/lens-shared/ui.js';

function createMockLukerContext({
    extensionNames = [],
    disabledExtensions = [],
    extensionSettings = {},
    locale = 'en',
} = {}) {
    const listeners = new Map();
    const localeTables = {};
    const eventSource = {
        on: (ev, fn) => {
            if (!listeners.has(ev)) listeners.set(ev, new Set());
            listeners.get(ev).add(fn);
        },
        off: (ev, fn) => listeners.get(ev)?.delete(fn),
        emit: async (ev, ...args) => {
            for (const fn of [...(listeners.get(ev) || [])]) {
                await fn(...args);
            }
        },
    };
    return {
        eventSource,
        eventTypes: { APP_READY: 'APP_READY', CHAT_CHANGED: 'CHAT_CHANGED' },
        extensionSettings: {
            disabledExtensions,
            ...extensionSettings,
        },
        listExtensionNames: () => [...extensionNames],
        addLocaleData: (loc, data) => {
            localeTables[loc] = { ...(localeTables[loc] || {}), ...data };
        },
        translate: (text) => localeTables[locale]?.[text] ?? text,
        getCurrentLocale: () => locale,
        accountStorage: null,
        saveSettings: async (_, opts) => opts?.onSaved?.(),
    };
}

beforeAll(() => {
    if (!globalThis.matchMedia) {
        globalThis.matchMedia = () => ({
            matches: false,
            addEventListener: () => {},
            removeEventListener: () => {},
        });
    }
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    if (!globalThis.cancelAnimationFrame) {
        globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    }
    globalThis.toastr = { error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() };
});

beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    globalThis.localStorage.clear();
    jest.restoreAllMocks();
});

afterEach(() => {
    deactivate();
});

describe('workbench registry (order-independent)', () => {
    test('registers workspaces/targets before and after mount and updates live rail & status on deregister/disable', async () => {
        const reg = createWorkbenchRegistry();
        let memEnabled = true;
        const mountedMemoryOpts = [];
        const shownMemoryOpts = [];
        const aiShowOpts = [];

        // Register BEFORE mount
        const unregMem = reg.registerWorkspace({
            id: 'memory',
            title: 'Memory Lens',
            icon: 'memory',
            order: 10,
            tone: 'memory',
            isEnabled: () => memEnabled,
            mount: (host, { opts }) => {
                mountedMemoryOpts.push(opts);
                const el = document.createElement('div');
                el.className = 'test-mem-ws';
                el.textContent = 'Memory workspace mounted';
                host.appendChild(el);
                return {
                    show: (showOpts) => shownMemoryOpts.push(showOpts),
                    destroy: () => el.remove(),
                };
            },
        });
        expect(reg.getWorkspaces().map(w => w.id)).toEqual(['memory']);

        const wb = mountWorkbench({
            registry: reg,
            startCollapsed: false,
            pages: {
                ask: () => {
                    const el = document.createElement('div');
                    el.className = 'test-ai-page';
                    return { el, show: (opts) => aiShowOpts.push(opts) };
                },
            },
        });

        // Initial connected fitToViewport measurement runs via win.refresh() right after mount
        await new Promise(r => globalThis.requestAnimationFrame(r));
        const layer = document.querySelector('.wbench');
        expect(layer.style.getPropertyValue('--wb-vh')).toBe(`${Math.round(window.innerHeight) / 100}px`);
        expect(layer.style.width).toBe(`${Math.round(window.innerWidth)}px`);

        // Rail renders built-in tabs + pre-mounted workspace
        const tabLabels = () => [...document.querySelectorAll('.wb-rail .wb-tab')].map(el => el.textContent);
        expect(tabLabels()).toContain('Memory Lens');

        // Register AFTER mount: rail and registry listeners update immediately
        let registryNotifications = 0;
        const unsub = reg.subscribe(() => { registryNotifications += 1; });
        const unregOrch = reg.registerWorkspace({
            id: 'orch',
            title: 'Orchestra Lens',
            icon: 'orch',
            order: 5,
            tone: 'orch',
            mount: () => {},
        });
        const unregAsk = reg.registerAskProvider({ id: 'chat-reader', label: 'Chat' });
        const unregSuggest = reg.registerSuggestRuleProvider({ id: 'mem-rules', rules: [] });

        expect(registryNotifications).toBeGreaterThanOrEqual(3);
        expect(reg.getWorkspaces().map(w => w.id)).toEqual(['orch', 'memory']);
        expect(tabLabels()).toContain('Orchestra Lens');
        expect(reg.getAskProviders().map(p => p.id)).toEqual(['chat-reader']);
        expect(reg.getSuggestRuleProviders().map(p => p.id)).toEqual(['mem-rules']);

        // Idempotent replace by id does not duplicate and stale unregister is a no-op
        const unregOrchNew = reg.registerWorkspace({
            id: 'orch',
            title: 'Orchestra V2',
            icon: 'orch',
            order: 5,
            tone: 'orch',
            mount: () => {},
        });
        expect(reg.getWorkspaces().filter(w => w.id === 'orch')).toHaveLength(1);
        expect(tabLabels()).toContain('Orchestra V2');
        unregOrch(); // stale unregister must not remove the replacement
        expect(reg.getWorkspaces().map(w => w.id)).toEqual(['orch', 'memory']);

        // Open the memory workspace and verify mount + show received navigation opts
        wb.open({ ws: 'memory', subview: 'nodes', focusId: 'n42' });
        expect(document.querySelector('.test-mem-ws')).not.toBeNull();
        expect(mountedMemoryOpts).toEqual([{ ws: 'memory', subview: 'nodes', focusId: 'n42' }]);
        expect(shownMemoryOpts).toEqual([{ ws: 'memory', subview: 'nodes', focusId: 'n42' }]);

        // Re-registering an already-mounted workspace unmounts stale view and remounts new mount()
        let v2Destroyed = false;
        const unregMemV2 = reg.registerWorkspace({
            id: 'memory',
            title: 'Memory V2',
            icon: 'memory',
            order: 10,
            tone: 'memory',
            isEnabled: () => memEnabled,
            mount: (host) => {
                const el = document.createElement('div');
                el.className = 'test-mem-ws-v2';
                host.appendChild(el);
                return () => { v2Destroyed = true; el.remove(); };
            },
        });
        expect(document.querySelector('.test-mem-ws')).toBeNull();
        expect(document.querySelector('.test-mem-ws-v2')).not.toBeNull();

        // Open core page with target options -> page: 'ai' routes to unified ask page and forwards opts
        wb.open({ page: 'ai', ws: 'memory', scope: 'character' });
        expect(aiShowOpts).toEqual([{ page: 'ai', ws: 'memory', scope: 'character' }]);

        // Switch back to memory v2, then disable via isEnabled + notify -> tears down active workspace
        wb.open({ ws: 'memory' });
        memEnabled = false;
        reg.notify();
        expect(v2Destroyed).toBe(true);
        expect(tabLabels()).not.toContain('Memory V2');
        expect(document.querySelector('.test-mem-ws-v2')).toBeNull();

        // Deregistration cleans up live state
        unregOrchNew();
        unregMem();
        unregMemV2();
        unregAsk();
        unregSuggest();
        unsub();

        expect(reg.getWorkspaces()).toEqual([]);
        expect(reg.getAskProviders()).toEqual([]);
        expect(reg.getSuggestRuleProviders()).toEqual([]);
        expect(tabLabels()).not.toContain('Orchestra V2');

        wb.close();
    });

    test('open({ page, ws, scope, subview, focusId }) queues before handler and forwards when wired', async () => {
        const reg = createWorkbenchRegistry();
        const received = [];

        // Called before handler exists -> queued
        const pendingPromise = reg.open({ page: 'ai', ws: 'memory', scope: 'character', subview: 'types', focusId: 'event' });
        expect(received).toEqual([]);

        reg.setOpenHandler(async (opts) => {
            received.push(opts);
            return opts;
        });

        await pendingPromise;
        expect(received).toEqual([
            { page: 'ai', ws: 'memory', scope: 'character', subview: 'types', focusId: 'event' },
        ]);

        // Subsequent call dispatches immediately
        await reg.open({ page: 'home', ws: 'preset' });
        expect(received).toHaveLength(2);
        expect(received[1]).toEqual({ page: 'home', ws: 'preset' });
    });

    test('collapse() returns false when unmounted or already collapsed and true when collapsing', () => {
        const reg = createWorkbenchRegistry();
        expect(reg.collapse()).toBe(false);

        let collapsed = false;
        reg.setCollapseHandler(() => {
            if (collapsed) return false;
            collapsed = true;
            return true;
        });
        expect(reg.collapse()).toBe(true);
        expect(reg.collapse()).toBe(false);
    });

    test('preserves property getters across register and get so dynamic labels stay live', () => {
        const reg = createWorkbenchRegistry();
        let lang = 'en';
        const dict = {
            en: { title: 'Memory graph', label: 'Memory graph', ask: 'Memory search' },
            zh: { title: '记忆图', label: '记忆图', ask: '记忆检索' },
        };

        const u1 = reg.registerWorkspace({
            id: 'memory',
            get title() { return dict[lang].title; },
            icon: 'memory',
            mount: () => {},
        });
        const u3 = reg.registerAskProvider({
            id: 'memory-ask',
            get label() { return dict[lang].ask; },
        });

        const wsBefore = reg.getWorkspaces()[0];
        const askBefore = reg.getAskProviders()[0];
        expect(wsBefore.title).toBe('Memory graph');
        expect(askBefore.label).toBe('Memory search');

        lang = 'zh';
        expect(wsBefore.title).toBe('记忆图');
        expect(askBefore.label).toBe('记忆检索');
        expect(reg.getWorkspaces()[0].title).toBe('记忆图');
        expect(reg.getAskProviders()[0].label).toBe('记忆检索');

        u1(); u3();
    });

    test('singleton exports match registry contract', () => {
        const u1 = registerWorkspace({ id: 'singleton-test', title: 'S', icon: 'home', mount: () => {} });
        const u3 = registerAskProvider({ id: 'a1' });
        const u4 = registerSuggestRuleProvider({ id: 's1' });
        const u5 = subscribeRegistry(() => {});
        expect(getWorkspaces().some(w => w.id === 'singleton-test')).toBe(true);
        expect(getAskProviders().some(p => p.id === 'a1')).toBe(true);
        expect(getSuggestRuleProviders().some(r => r.id === 's1')).toBe(true);
        expect(typeof openWorkbench).toBe('function');
        expect(typeof setOpenHandler).toBe('function');
        u1(); u3(); u4(); u5();
    });
});

describe('workbench index bootstrap', () => {
    test('activate mounts corner pill on APP_READY, adds wand item, and supports Alt+W', async () => {
        const menu = document.createElement('div');
        menu.id = 'extensionsMenu';
        document.body.appendChild(menu);

        const ctx = createMockLukerContext({
            extensionSettings: { workbench: { pill: true, hotkey: 'alt+w' } },
        });
        globalThis.Luker = { getContext: () => ctx };
        activate();

        // Wand menu item added
        const wandItem = document.getElementById('luker_workbench_wand_item');
        expect(wandItem).not.toBeNull();
        expect(wandItem.textContent).toContain('Workbench');

        // APP_READY mounts collapsed pill and injects workbench/style.css without duplicate tokens.css <link>
        await ctx.eventSource.emit('APP_READY');
        expect(document.querySelector('.wbench .wb-pill')).not.toBeNull();
        expect(document.querySelector('.wbench .wb-win').hidden).toBe(true);
        expect(document.querySelectorAll('link[href*="lens-shared/tokens.css"]')).toHaveLength(0);
        expect(document.querySelectorAll('link[href*="workbench/style.css"]')).toHaveLength(1);

        // Alt+W opens and toggles
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', altKey: true, bubbles: true }));
        await new Promise(r => setTimeout(r, 20));
        expect(document.querySelector('.wbench .wb-win').hidden).toBe(false);

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', altKey: true, bubbles: true }));
        await new Promise(r => setTimeout(r, 20));
        expect(document.querySelector('.wbench .wb-win').hidden).toBe(true);

        // openWorkbench({ page: 'ai', ws: 'memory', scope: 'character' }) opens core AI page without mounting memory workspace
        let memoryMountedOpts = [];
        const unreg = registerWorkspace({
            id: 'memory',
            title: 'Memory',
            icon: 'memory',
            mount: (_host, { opts }) => { memoryMountedOpts.push(opts); },
        });
        await openWorkbench({ page: 'ai', ws: 'memory', scope: 'character' });
        expect(document.querySelector('.wbench .wb-win').hidden).toBe(false);
        expect(document.querySelector('.wb-tab[aria-selected="true"]').textContent).toContain('AI Assistant');
        expect(memoryMountedOpts).toEqual([]);

        // openWorkbench({ ws: 'memory', subview: 'nodes', focusId: 'n1' }) mounts the workspace directly with opts
        await openWorkbench({ ws: 'memory', subview: 'nodes', focusId: 'n1' });
        expect(document.querySelector('.wb-tab[aria-selected="true"]').textContent).toContain('Memory');
        expect(memoryMountedOpts).toEqual([{ ws: 'memory', subview: 'nodes', focusId: 'n1' }]);

        // openWorkbench() with no args when already expanded focuses the workbench window
        const outsideBtn = document.createElement('button');
        document.body.appendChild(outsideBtn);
        outsideBtn.focus();
        expect(document.activeElement).toBe(outsideBtn);
        await openWorkbench();
        expect(document.activeElement).toBe(document.querySelector('.wbench .wb-win'));
        outsideBtn.remove();
        unreg();
    });

    test('topbar mode stays lazy on cold start, deduplicates concurrent opens, and cancels stale mounts on deactivate', async () => {
        const topHolder = document.createElement('div');
        topHolder.id = 'top-settings-holder';
        const menu = document.createElement('div');
        menu.id = 'extensionsMenu';
        document.body.append(topHolder, menu);

        let registeredApi = null;
        const ctx = createMockLukerContext({
            extensionSettings: { workbench: { entryMode: 'topbar', hotkey: 'alt+w' } },
        });
        ctx.registerExtensionApi = (_name, api) => { registeredApi = api; };
        globalThis.Luker = { getContext: () => ctx };

        activate();
        await ctx.eventSource.emit('APP_READY');

        // Cold start registers public API and entry surfaces without mounting Workbench or loading full style.css
        expect(registeredApi?.apiVersion).toBe(1);
        expect(document.getElementById('workbench_topbar_drawer')).not.toBeNull();
        expect(document.getElementById('luker_workbench_wand_item')).not.toBeNull();
        expect(document.getElementById('luker-workbench-entry-css')).not.toBeNull();
        expect(document.querySelector('.wbench')).toBeNull();
        expect(document.querySelector('link[href*="workbench/style.css"]')).toBeNull();
        expect(registeredApi.collapse()).toBe(false);
        expect(document.querySelector('.wbench')).toBeNull();

        // Concurrent opens share one lazy mount and produce a single Workbench window
        await Promise.all([
            openWorkbench({ page: 'home' }),
            openWorkbench({ page: 'ask' }),
        ]);
        expect(document.querySelectorAll('.wbench')).toHaveLength(1);
        expect(document.querySelectorAll('link[href*="workbench/style.css"]')).toHaveLength(1);
        expect(document.querySelector('.wbench .wb-win').hidden).toBe(false);

        deactivate();
        expect(document.querySelector('.wbench')).toBeNull();
        expect(document.getElementById('luker-workbench-entry-css')).toBeNull();

        // Deactivating while a pill-mode lazy mount is in flight must never leave a stale mounted window
        ctx.extensionSettings.workbench.entryMode = 'pill';
        document.head.innerHTML = '';
        activate();
        deactivate();
        await new Promise(r => setTimeout(r, 20));
        expect(document.querySelector('.wbench')).toBeNull();
        expect(document.querySelector('link[href*="workbench/style.css"]')).toBeNull();
    });
});

describe('workbench boundary and locale-data contracts', () => {
    test('workbench i18n tables have matching zh-cn and zh-tw key sets without unescaped semicolons', () => {
        const cnKeys = Object.keys(WB_ZH_CN).sort();
        const twKeys = Object.keys(WB_ZH_TW).sort();
        expect(cnKeys).toEqual(twKeys);

        for (const key of cnKeys) {
            expect(key.replace(/\\;/g, '')).not.toContain(';');
        }
    });

    test('segmented with iconOnlyMobile sets aria-label and title fallback on each button', () => {
        const seg = segmented([
            { value: 'studio', label: '图像工作台', iconName: 'image' },
            { value: 'run', label: '运行详情', iconName: 'play', title: '自定义标题' },
        ], 'studio', () => {}, { iconOnlyMobile: true });
        const buttons = [...seg.querySelectorAll('.lw-seg-btn')];
        expect(buttons[0].getAttribute('aria-label')).toBe('图像工作台');
        expect(buttons[0].getAttribute('title')).toBe('图像工作台');
        expect(buttons[1].getAttribute('aria-label')).toBe('运行详情');
        expect(buttons[1].getAttribute('title')).toBe('自定义标题');
    });

    test('scheduleNotify coalesces microtask bursts, cancels on sync notify or reset, and coalesces SETTINGS_UPDATED across plugins', async () => {
        const reg = createWorkbenchRegistry();
        let calls = 0;
        reg.subscribe(() => { calls += 1; });

        reg.scheduleNotify();
        reg.scheduleNotify();
        reg.scheduleNotify();
        expect(calls).toBe(0);
        await Promise.resolve();
        expect(calls).toBe(1);

        reg.scheduleNotify();
        reg.notify();
        expect(calls).toBe(2);
        await Promise.resolve();
        expect(calls).toBe(2);

        const unreg = reg.registerWorkspace({ id: 'ws-sync', title: 'Sync', icon: 'home', mount: () => {} });
        expect(calls).toBe(3);
        unreg();
        expect(calls).toBe(4);

        reg.scheduleNotify();
        reg.reset();
        await Promise.resolve();
        expect(calls).toBe(4);

        const listeners = new Map();
        const bus = {
            on(evt, fn) {
                if (!listeners.has(evt)) listeners.set(evt, new Set());
                listeners.get(evt).add(fn);
                return () => listeners.get(evt)?.delete(fn);
            },
            emit(evt) {
                for (const fn of [...(listeners.get(evt) || [])]) fn();
            },
        };
        const handles = [];
        for (let i = 0; i < 6; i++) {
            let val = false;
            handles.push(reg.registerSettings({
                apiVersion: 1,
                id: `ext_${i}`,
                title: `Ext ${i}`,
                store: {
                    get: () => val,
                    set: (_k, v) => { val = v; },
                    subscribe: (fn) => bus.on('settings_updated', fn),
                },
                groups: [{ id: 'g', title: 'G', fields: [{ key: 'enabled', type: 'toggle', label: 'Enabled' }] }],
            }));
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
});
