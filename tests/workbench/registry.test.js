// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest } from '@jest/globals';

import {
    createWorkbenchRegistry,
    registerWorkspace,
    registerAskProvider,
    registerSuggestRuleProvider,
    open as openWorkbench,
    setOpenHandler,
    collapse as collapseWorkbench,
    setCollapseHandler,
    getWorkspaces,
    getAskProviders,
    getSuggestRuleProviders,
    subscribe as subscribeRegistry,
} from '../../public/scripts/extensions/workbench/registry.js';

describe('workbench registry (order-independent state machine)', () => {
    test('registers, sorts, replaces, ignores stale unregister, filters disabled entries, and notifies subscribers', () => {
        const reg = createWorkbenchRegistry();
        let memEnabled = true;
        let notifications = 0;
        const unsub = reg.subscribe(() => { notifications += 1; });

        const unregMem = reg.registerWorkspace({
            id: 'memory',
            title: 'Memory Lens',
            icon: 'memory',
            order: 10,
            tone: 'memory',
            isEnabled: () => memEnabled,
            mount: () => {},
        });
        const unregOrch = reg.registerWorkspace({
            id: 'orch',
            title: 'Orchestra Lens',
            icon: 'orch',
            order: 5,
            tone: 'orch',
            mount: () => {},
        });
        const unregPreset = reg.registerWorkspace({
            id: 'preset',
            title: 'Preset Lens',
            icon: 'preset',
            order: 5,
            advancedOnly: true,
            mount: () => {},
        });
        const unregAsk = reg.registerAskProvider({ id: 'chat-reader', label: 'Chat', order: 2 });
        const unregSuggest = reg.registerSuggestRuleProvider({ id: 'mem-rules', rules: [], order: 1 });

        expect(notifications).toBe(5);
        // Sorted by order ascending, then registration sequence for equal order
        expect(reg.getWorkspaces().map(w => w.id)).toEqual(['orch', 'preset', 'memory']);
        expect(reg.getAskProviders().map(p => p.id)).toEqual(['chat-reader']);
        expect(reg.getSuggestRuleProviders().map(r => r.id)).toEqual(['mem-rules']);

        // Idempotent replace by id keeps original sequence position without duplicating
        const unregOrchV2 = reg.registerWorkspace({
            id: 'orch',
            title: 'Orchestra V2',
            icon: 'orch',
            order: 5,
            tone: 'orch',
            mount: () => {},
        });
        expect(reg.getWorkspaces().map(w => [w.id, w.title])).toEqual([
            ['orch', 'Orchestra V2'],
            ['preset', 'Preset Lens'],
            ['memory', 'Memory Lens'],
        ]);

        // Stale unregister handle must not remove the replacement
        unregOrch();
        expect(reg.getWorkspaces().map(w => w.id)).toEqual(['orch', 'preset', 'memory']);

        // enabledOnly respects dynamic isEnabled predicate and simple-mode advancedOnly gate
        expect(reg.getWorkspaces({ enabledOnly: true, uiMode: 'advanced' }).map(w => w.id)).toEqual(['orch', 'preset', 'memory']);
        expect(reg.getWorkspaces({ enabledOnly: true, uiMode: 'simple' }).map(w => w.id)).toEqual(['orch', 'memory']);

        memEnabled = false;
        reg.notify();
        expect(reg.getWorkspaces({ enabledOnly: true, uiMode: 'advanced' }).map(w => w.id)).toEqual(['orch', 'preset']);
        expect(reg.getWorkspaces().map(w => w.id)).toEqual(['orch', 'preset', 'memory']);

        // Throwing isEnabled predicate is isolated as disabled without crashing enumeration
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const unregBroken = reg.registerWorkspace({
            id: 'broken',
            title: 'Broken',
            order: 20,
            isEnabled: () => { throw new Error('probe failed'); },
        });
        expect(reg.getWorkspaces({ enabledOnly: true, uiMode: 'advanced' }).map(w => w.id)).toEqual(['orch', 'preset']);
        expect(errSpy).toHaveBeenCalled();
        errSpy.mockRestore();

        // Deregistration removes active entries and notifies
        unregOrchV2();
        unregPreset();
        unregMem();
        unregBroken();
        unregAsk();
        unregSuggest();
        unsub();

        expect(reg.getWorkspaces()).toEqual([]);
        expect(reg.getAskProviders()).toEqual([]);
        expect(reg.getSuggestRuleProviders()).toEqual([]);
    });

    test('open({ page, ws, scope, subview, focusId }) queues before handler and forwards when wired', async () => {
        const reg = createWorkbenchRegistry();
        const received = [];

        // Called before handler exists -> queued and coalesced to latest pending target
        const pendingFirst = reg.open({ page: 'home', ws: 'preset' });
        const pendingLatest = reg.open({ page: 'ai', ws: 'memory', scope: 'character', subview: 'types', focusId: 'event' });
        expect(received).toEqual([]);

        reg.setOpenHandler(async (opts) => {
            received.push(opts);
            return opts;
        });

        const [res1, res2] = await Promise.all([pendingFirst, pendingLatest]);
        const expected = { page: 'ai', ws: 'memory', scope: 'character', subview: 'types', focusId: 'event' };
        expect(received).toEqual([expected]);
        expect(res1).toEqual(expected);
        expect(res2).toEqual(expected);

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
            en: { title: 'Memory graph', ask: 'Memory search' },
            zh: { title: '记忆图', ask: '记忆检索' },
        };

        const u1 = reg.registerWorkspace({
            id: 'memory',
            get title() { return dict[lang].title; },
            icon: 'memory',
            mount: () => {},
        });
        const u2 = reg.registerAskProvider({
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

        u1();
        u2();
    });

    test('singleton exports match registry contract', () => {
        const u1 = registerWorkspace({ id: 'singleton-test', title: 'S', icon: 'home', mount: () => {} });
        const u2 = registerAskProvider({ id: 'a1' });
        const u3 = registerSuggestRuleProvider({ id: 's1' });
        const u4 = subscribeRegistry(() => {});
        expect(getWorkspaces().some(w => w.id === 'singleton-test')).toBe(true);
        expect(getAskProviders().some(p => p.id === 'a1')).toBe(true);
        expect(getSuggestRuleProviders().some(r => r.id === 's1')).toBe(true);
        expect(typeof openWorkbench).toBe('function');
        expect(typeof setOpenHandler).toBe('function');
        expect(typeof collapseWorkbench).toBe('function');
        expect(typeof setCollapseHandler).toBe('function');
        u1();
        u2();
        u3();
        u4();
    });

    test('scheduleNotify coalesces microtask bursts, cancels on sync notify or reset, and coalesces external settings updates', async () => {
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
