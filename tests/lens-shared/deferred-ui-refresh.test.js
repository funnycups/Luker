/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    createVisibilityRefreshController,
    isElementInHiddenContainer,
    setElementVisible,
} from '../../public/scripts/lens-shared/deferred-ui-refresh.js';
import { createEmitter } from '../../public/scripts/lens-shared/settings-schema/core.js';
import { renderNativeEntry, renderNativeSettings } from '../../public/scripts/lens-shared/settings-schema/native.js';
import { renderWorkbenchSettings } from '../../public/scripts/lens-shared/settings-schema/workbench.js';

const flushMicrotasks = () => new Promise(resolve => setTimeout(resolve, 0));

describe('deferred-ui-refresh & visibility-gated settings-schema updates', () => {
    let listeners;
    let presets;

    function emit(evt, payload) {
        for (const fn of [...(listeners.get(evt) || [])]) fn(payload);
    }

    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        listeners = new Map();
        presets = ['PresetAlpha'];
        if (!globalThis.CSS) globalThis.CSS = {};
        if (typeof globalThis.CSS.escape !== 'function') {
            globalThis.CSS.escape = (s) => String(s);
        }
        globalThis.Luker = {
            getContext: () => ({
                translate: (s) => String(s ?? ''),
                eventTypes: {
                    PRESET_CHANGED: 'preset_changed',
                    OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
                    SETTINGS_UPDATED: 'settings_updated',
                },
                eventSource: {
                    on(evt, fn) {
                        if (!listeners.has(evt)) listeners.set(evt, []);
                        listeners.get(evt).push(fn);
                    },
                    removeListener(evt, fn) {
                        const arr = listeners.get(evt) || [];
                        const idx = arr.indexOf(fn);
                        if (idx >= 0) arr.splice(idx, 1);
                    },
                },
                presets: {
                    list: () => presets.map(name => ({ collection: 'openai', name })),
                    getGroups: () => [],
                },
                getPresetManager: () => ({ getAllPresets: () => [...presets] }),
            }),
        };
    });

    afterEach(() => {
        document.body.innerHTML = '';
        delete globalThis.Luker;
        jest.restoreAllMocks();
    });

    test('setElementVisible toggles .displayNone and optional hidden without calling getComputedStyle', () => {
        const computedSpy = jest.spyOn(window, 'getComputedStyle');
        const el = document.createElement('div');
        el.style.display = 'none';
        document.body.appendChild(el);

        setElementVisible(el, false, { syncHidden: true });
        expect(el.classList.contains('displayNone')).toBe(true);
        expect(el.hidden).toBe(true);

        setElementVisible(el, true, { syncHidden: true });
        expect(el.classList.contains('displayNone')).toBe(false);
        expect(el.hidden).toBe(false);
        expect(el.style.display).toBe('');
        expect(computedSpy).not.toHaveBeenCalled();
    });

    test('createVisibilityRefreshController defers hidden updates across nested drawer + inline-drawer and flushes once visible', async () => {
        const computedSpy = jest.spyOn(window, 'getComputedStyle');
        document.body.innerHTML = `
            <div id="rm_extensions_block" class="drawer-content closedDrawer">
                <div class="inline-drawer">
                    <div class="inline-drawer-header">
                        <div class="inline-drawer-icon down"></div>
                    </div>
                    <div class="inline-drawer-content">
                        <div id="target_node"></div>
                    </div>
                </div>
            </div>
        `;
        const drawer = document.getElementById('rm_extensions_block');
        const icon = document.querySelector('.inline-drawer-icon');
        const target = document.getElementById('target_node');

        let refreshes = 0;
        const controller = createVisibilityRefreshController({
            getTarget: () => target,
            coalesce: 'microtask',
            onRefresh: () => { refreshes += 1; },
        });

        expect(isElementInHiddenContainer(target)).toBe(true);

        // Multiple broadcasts while closed -> zero refreshes
        controller.schedule();
        controller.schedule();
        controller.schedule();
        await flushMicrotasks();
        expect(refreshes).toBe(0);
        expect(controller.isDirty()).toBe(true);

        // Opening outer drawer while inline-drawer stays collapsed -> still deferred
        drawer.classList.replace('closedDrawer', 'openDrawer');
        await flushMicrotasks();
        expect(refreshes).toBe(0);
        expect(controller.isDirty()).toBe(true);

        // Expanding inline-drawer -> flushes exactly once
        icon.classList.replace('down', 'up');
        await flushMicrotasks();
        expect(refreshes).toBe(1);
        expect(controller.isDirty()).toBe(false);

        // Burst while visible coalesces into a single microtask refresh
        controller.schedule();
        controller.schedule();
        controller.schedule();
        expect(refreshes).toBe(1);
        await flushMicrotasks();
        expect(refreshes).toBe(2);

        expect(computedSpy).not.toHaveBeenCalled();
        controller.destroy();
    });

    test('renderNativeSettings and renderNativeEntry skip DOM refreshes while outer drawer is closed or panel is collapsed, then flush on reveal', async () => {
        const drawer = document.createElement('div');
        drawer.id = 'rm_extensions_block';
        drawer.className = 'drawer-content closedDrawer';
        const host = document.createElement('div');
        drawer.appendChild(host);
        document.body.appendChild(drawer);

        const emitter = createEmitter();
        let statusText = 'Initial';
        let bodyFieldUpdates = 0;
        const data = { preset: 'PresetAlpha' };
        const def = {
            apiVersion: 1,
            id: 'deferred_native_test',
            title: 'Deferred Native',
            status: () => statusText,
            store: {
                get: (k) => data[k],
                set: async (k, v) => {
                    data[k] = v;
                    emitter.emit();
                },
                subscribe: emitter.subscribe,
            },
            groups: [{
                id: 'g1',
                title: 'General',
                fields: [
                    {
                        key: 'preset',
                        type: 'preset-ref',
                        label: 'Preset',
                    },
                    {
                        type: 'custom',
                        mount: () => ({
                            update: () => { bodyFieldUpdates += 1; },
                        }),
                    },
                ],
            }],
        };

        const nativeView = renderNativeSettings(def, host, { id: 'deferred_native_panel' });
        const entryHost = document.createElement('div');
        drawer.appendChild(entryHost);
        const entryView = renderNativeEntry(def, entryHost, { id: 'deferred_native_entry', onOpen: () => {} });

        const updatesAfterMount = bodyFieldUpdates;
        const headerStatus = nativeView.el.querySelector('.lns-status');
        const entryStatus = entryView.el.querySelector('.lns-status');
        const selectEl = nativeView.el.querySelector('select');
        expect(headerStatus.textContent).toBe('Initial');
        expect(entryStatus.textContent).toBe('Initial');

        // Emit settings & preset events while outer drawer is closed -> zero hidden DOM work
        statusText = 'Updated';
        presets.push('PresetBeta');
        data.preset = 'PresetBeta';
        emit('settings_updated');
        emit('preset_changed');
        emit('oai_preset_changed_after');
        await flushMicrotasks();

        expect(bodyFieldUpdates).toBe(updatesAfterMount);
        expect(headerStatus.textContent).toBe('Initial');
        expect(entryStatus.textContent).toBe('Initial');
        expect([...selectEl.options].map(o => o.value)).not.toContain('PresetBeta');

        // Opening outer drawer flushes visible header & entry statuses while keeping collapsed body deferred
        drawer.classList.replace('closedDrawer', 'openDrawer');
        await flushMicrotasks();

        expect(headerStatus.textContent).toBe('Updated');
        expect(entryStatus.textContent).toBe('Updated');
        expect(bodyFieldUpdates).toBe(updatesAfterMount);
        expect([...selectEl.options].map(o => o.value)).not.toContain('PresetBeta');

        // Expanding the panel flushes body fields and picks up new preset options
        nativeView.el.querySelector('.inline-drawer-header .inline-drawer-icon').classList.replace('down', 'up');
        await flushMicrotasks();

        expect(bodyFieldUpdates).toBe(updatesAfterMount + 1);
        expect([...selectEl.options].map(o => o.value)).toContain('PresetBeta');
        expect(selectEl.value).toBe('PresetBeta');

        nativeView.destroy();
        entryView.destroy();
    });

    test('renderWorkbenchSettings defers refreshes when hidden and flushes when shown again', async () => {
        const wbHost = document.createElement('div');
        wbHost.className = 'wbench';
        wbHost.hidden = true;
        document.body.appendChild(wbHost);

        const emitter = createEmitter();
        let reads = 0;
        const data = { label: 'v1' };
        const def = {
            apiVersion: 1,
            id: 'deferred_wb_test',
            title: 'Deferred WB',
            store: {
                get: (k) => {
                    if (k === 'label') reads += 1;
                    return data[k];
                },
                set: async (k, v) => {
                    data[k] = v;
                    emitter.emit();
                },
                subscribe: emitter.subscribe,
            },
            groups: [{
                id: 'g1',
                title: 'General',
                fields: [{ key: 'label', type: 'text', label: 'Label' }],
            }],
        };

        const view = renderWorkbenchSettings(def, wbHost, { toast: () => {} });
        const input = wbHost.querySelector('input[type="text"]');
        expect(input.value).toBe('v1');
        const readsAfterMount = reads;

        data.label = 'v2';
        emit('settings_updated');
        await flushMicrotasks();
        expect(reads).toBe(readsAfterMount);
        expect(input.value).toBe('v1');

        wbHost.hidden = false;
        await flushMicrotasks();
        expect(reads).toBeGreaterThan(readsAfterMount);
        expect(input.value).toBe('v2');

        view.destroy();
    });
});
