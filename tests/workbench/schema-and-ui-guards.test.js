/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { switchControl, confirmDialog, promptDialog } from '../../public/scripts/lens-shared/ui.js';
import { summaryModelToLines } from '../../public/scripts/lens-shared/behavior-summary.js';
import { createWorldBookIo } from '../../public/scripts/lens-shared/targets/card-world.js';
import { resolveLodash } from '../../public/scripts/lens-shared/targets/lodash-fallback.js';
import { createEmitter, writeField } from '../../public/scripts/lens-shared/settings-schema/core.js';
import { renderNativeSettings } from '../../public/scripts/lens-shared/settings-schema/native.js';
import { renderWorkbenchSettings } from '../../public/scripts/lens-shared/settings-schema/workbench.js';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { activate, resetWorkbenchForTest } from '../../public/scripts/extensions/workbench/index.js';
import { createSettingsPage } from '../../public/scripts/extensions/workbench/pages/settings.js';
import { createAskPage } from '../../public/scripts/extensions/workbench/pages/ask.js';
import { askSystemPrompt } from '../../public/scripts/extensions/workbench/model/ask.js';
import { captureModules } from '../../public/scripts/extensions/workbench/model/modules.js';
import { createWorldTarget } from '../../public/scripts/extensions/workbench/targets/world.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('settings-schema, lens-shared UI, and workbench lifecycle guards', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        if (!globalThis.requestAnimationFrame) {
            globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
        }
        if (!globalThis.CSS) globalThis.CSS = {};
        if (typeof globalThis.CSS.escape !== 'function') {
            globalThis.CSS.escape = (s) => String(s);
        }
    });

    afterEach(() => {
        resetWorkbenchForTest();
        delete globalThis.Luker;
        delete globalThis.toastr;
        jest.restoreAllMocks();
    });

    test('switchControl derives toggle state from aria-checked without stale closure desync on rollback', async () => {
        const seen = [];
        const sw = switchControl('Enable feature', false, (v) => seen.push(v));
        expect(sw.getAttribute('aria-checked')).toBe('false');

        // External in-place sync sets aria-checked to true
        sw.setAttribute('aria-checked', 'true');
        sw.click();
        expect(sw.getAttribute('aria-checked')).toBe('false');
        expect(seen).toEqual([false]);

        // Inside renderWorkbenchSettings: failing store.set rolls switch back and next single click succeeds
        let failNext = true;
        let flag = false;
        const def = {
            apiVersion: 1,
            id: 'sw_rollback',
            title: 'Switch Rollback',
            store: {
                get: () => flag,
                set: async (_k, v) => {
                    if (failNext) throw new Error('disk full');
                    flag = Boolean(v);
                },
            },
            groups: [{
                id: 'g',
                title: 'G',
                fields: [{ key: 'enabled', type: 'toggle', label: 'Enabled' }],
            }],
        };
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const host = document.createElement('div');
        document.body.appendChild(host);
        const view = renderWorkbenchSettings(def, host, { toast: () => {} });
        const fieldSwitch = host.querySelector('.lss-field .lw-switch');

        fieldSwitch.click();
        await flush();
        expect(fieldSwitch.getAttribute('aria-checked')).toBe('false');

        failNext = false;
        fieldSwitch.click();
        await flush();
        expect(flag).toBe(true);
        expect(fieldSwitch.getAttribute('aria-checked')).toBe('true');
        view.destroy();
    });

    test('settings-schema refreshes catalog events, guards destroyed writes, syncs focused native select, and retries failed saves on unchanged values', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const listeners = new Map();
        const emit = (evt) => {
            for (const fn of [...(listeners.get(evt) || [])]) fn();
        };
        let presets = ['PresetA'];
        globalThis.Luker = {
            getContext: () => ({
                translate: (s) => s,
                eventTypes: {
                    PRESET_CHANGED: 'preset_changed',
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
                presets: { list: () => presets.map(name => ({ name })) },
            }),
        };

        const emitter = createEmitter();
        const data = { preset: 'PresetA', prompt: 'Saved prompt' };
        const saveCalls = [];
        let rejectStoreSet = false;
        let deferredWriteResolve = null;

        const def = {
            apiVersion: 1,
            id: 'schema_retry',
            title: 'Schema Retry',
            store: {
                get: (k) => data[k],
                set: async (k, v) => {
                    saveCalls.push([k, v]);
                    if (deferredWriteResolve) {
                        await new Promise((r) => { deferredWriteResolve = r; });
                    }
                    if (rejectStoreSet) throw new Error('EACCES');
                    data[k] = v;
                    emitter.emit();
                },
                subscribe: emitter.subscribe,
            },
            groups: [{
                id: 'main',
                title: 'Main',
                fields: [
                    { key: 'preset', type: 'preset-ref', label: 'Preset' },
                    { key: 'prompt', type: 'textarea', label: 'Prompt' },
                ],
            }],
        };

        // 1. Workbench settings catalog refresh + save-failure same-value blur retry
        const wbHost = document.createElement('div');
        document.body.appendChild(wbHost);
        const wbView = renderWorkbenchSettings(def, wbHost, { toast: () => {} });
        const wbSelect = wbHost.querySelector('select');
        expect([...wbSelect.options].map(o => o.value)).toContain('PresetA');

        presets = ['PresetA', 'PresetB'];
        emit('preset_changed');
        expect([...wbSelect.options].map(o => o.value)).toContain('PresetB');

        // Simulate debounced save failing on server (store.set updates memory, but SETTINGS_UPDATED never fires)
        const textarea = wbHost.querySelector('textarea');
        textarea.focus();
        textarea.value = '  Unsaved edit  ';
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new Event('change', { bubbles: true }));
        textarea.dispatchEvent(new Event('blur'));
        await flush();
        expect(saveCalls).toEqual([['prompt', '  Unsaved edit  ']]);
        expect(textarea.value).toBe('  Unsaved edit  ');

        // User focuses and blurs (Tab) without modifying text -> re-saves same value because SETTINGS_UPDATED never arrived
        textarea.focus();
        textarea.dispatchEvent(new Event('blur'));
        await flush();
        expect(saveCalls).toEqual([
            ['prompt', '  Unsaved edit  '],
            ['prompt', '  Unsaved edit  '],
        ]);

        // Once server persistence succeeds and emits SETTINGS_UPDATED, focus + blur on unchanged field does NOT re-save
        emit('settings_updated');
        textarea.focus();
        textarea.dispatchEvent(new Event('blur'));
        await flush();
        expect(saveCalls).toHaveLength(2);

        // Also test rejecting store.set: draft value stays in textarea and next focus+blur retries
        rejectStoreSet = true;
        textarea.focus();
        textarea.value = 'Draft surviving error';
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new Event('change', { bubbles: true }));
        textarea.dispatchEvent(new Event('blur'));
        await flush();
        expect(textarea.value).toBe('Draft surviving error');

        rejectStoreSet = false;
        textarea.focus();
        textarea.dispatchEvent(new Event('blur'));
        await flush();
        expect(data.prompt).toBe('Draft surviving error');
        emit('settings_updated');

        // Destroyed guard: in-flight write finishing after destroy() does not touch custom/DOM
        let customUpdates = 0;
        const customDef = {
            ...def,
            id: 'custom_destroy_guard',
            groups: [
                ...def.groups,
                {
                    id: 'c',
                    title: 'C',
                    fields: [{
                        type: 'custom',
                        mount: () => ({ update: () => { customUpdates++; } }),
                    }],
                },
            ],
        };
        const guardHost = document.createElement('div');
        document.body.appendChild(guardHost);
        const guardView = renderWorkbenchSettings(customDef, guardHost, { toast: () => {} });
        const updatesBefore = customUpdates;
        deferredWriteResolve = true;
        const guardTextarea = guardHost.querySelector('textarea');
        guardTextarea.value = 'Late write';
        guardTextarea.dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        const releaseWrite = deferredWriteResolve;
        deferredWriteResolve = null;
        guardView.destroy();
        releaseWrite();
        await flush();
        expect(customUpdates).toBe(updatesBefore);

        wbView.destroy();

        // 2. Native settings <select> sync while focused when options change
        const nativeHost = document.createElement('div');
        document.body.appendChild(nativeHost);
        data.preset = 'PresetB';
        const nativeView = renderNativeSettings(def, nativeHost);
        const nativeSelect = nativeHost.querySelector('select');
        expect(nativeSelect.value).toBe('PresetB');
        nativeSelect.focus();
        presets = ['PresetA', 'PresetB', 'PresetC'];
        emit('preset_changed');
        expect(nativeSelect.value).toBe('PresetB');
        nativeView.destroy();
    });

    test('writeField re-clamps after integer rounding, lodash fallback blocks prototype pollution, and dialogs and summaries behave safely', async () => {
        let written = null;
        const store = { get: () => written, set: (_k, v) => { written = v; } };
        await writeField({ key: 'n', type: 'number', label: 'N', min: 0.4, max: 2.6, step: 1 }, store, 3);
        expect(written).toBe(2.6);
        await writeField({ key: 'n', type: 'number', label: 'N', min: 0.4, max: 2.6, step: 1 }, store, 0);
        expect(written).toBe(0.4);

        const _ = resolveLodash({});
        const target = {};
        _.set(target, '__proto__.polluted', 'yes');
        _.set(target, 'a.constructor.prototype.polluted', 'yes');
        expect(({}).polluted).toBeUndefined();
        expect(_.unset(target, '__proto__.toString')).toBe(false);
        expect(typeof ({}).toString).toBe('function');

        // summaryModelToLines handles plain-text row.text
        expect(summaryModelToLines({
            rows: [
                { role: 'Mode', text: '  Direct plain row  ' },
                { role: 'Slot', template: 'Uses ${p}', tokens: { p: { text: 'PresetA' } } },
            ],
        })).toEqual([
            'Mode: Direct plain row',
            'Slot: Uses PresetA',
        ]);

        // promptDialog has no 500-char default cap
        const promptHost = document.createElement('div');
        document.body.appendChild(promptHost);
        const pPromise = promptDialog(promptHost, { title: 'Long input' });
        const pInput = promptHost.querySelector('input');
        expect(pInput.hasAttribute('maxlength')).toBe(false);
        promptHost.querySelector('.lw-dialog-foot button').click();
        await expect(pPromise).resolves.toBeNull();

        // confirmDialog catches rejected onOk without unhandled rejection
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const toastrError = jest.fn();
        globalThis.toastr = { error: toastrError };
        const confirmHost = document.createElement('div');
        document.body.appendChild(confirmHost);
        const cPromise = confirmDialog(confirmHost, {
            title: 'Danger',
            onOk: async () => { throw new Error('Backend exploded'); },
        });
        const buttons = confirmHost.querySelectorAll('.lw-dialog-foot button');
        buttons[1].click();
        await flush();
        expect(toastrError).toHaveBeenCalledWith('Backend exploded');
        buttons[0].click();
        await expect(cPromise).resolves.toBe(false);

        // createWorldBookIo saveBook error uses "Could not save..."
        const io = createWorldBookIo(() => ({}));
        await expect(io.saveBook('Chronicles', {})).rejects.toThrow('Could not save "Chronicles", so nothing was changed');
    });

    test('workbench registry reset, settings page, Ask prompt and untruncated items, hot-enable topbar, modules capture, and world target launch reset', async () => {
        // registry.reset() keeps advanced fallback
        const reg = createWorkbenchRegistry();
        reg.setUiMode('simple', {});
        reg.reset();
        expect(reg.getUiMode({})).toBe('advanced');

        // askSystemPrompt stages changes via wb_propose_* tools for user confirmation before writing
        const sysPrompt = askSystemPrompt();
        expect(sysPrompt).toContain('wb_propose_');
        expect(sysPrompt).toContain('wb_answer');
        expect(sysPrompt).toContain('在用户点击应用前不会写入任何设置');

        // captureModules preserves values > 64 KiB without skipped: true
        const hugeText = 'x'.repeat(80 * 1024);
        const capReg = createWorkbenchRegistry();
        capReg.registerSettings({
            apiVersion: 1,
            id: 'big_mod',
            title: 'Big Mod',
            store: { get: () => hugeText, set: () => {} },
            groups: [{ id: 'g', title: 'G', fields: [{ key: 'blob', type: 'textarea', label: 'Blob' }] }],
            quickTiers: {
                tiers: [
                    { id: 'off', label: 'Off', apply: () => {} },
                    { id: 'on', label: 'On', apply: () => {} },
                ],
                detect: () => 'on',
                capture: () => ({ blob: hugeText }),
                restore: () => {},
            },
        });
        const captured = captureModules({}, { registry: capReg, core: false });
        expect(captured['big_mod:blob']).toEqual({ exists: true, value: hugeText });

        // Settings page: routes auxiliaryCard to API Settings when 'api' page exists, falls back to Open Connection Manager otherwise, shows Interface mode row, Restore N ignored repaints immediately
        let currentSettings = { ai: { default: {} }, ask: { sources: {} }, rules: {}, dismissed: { r1: true, r2: true } };
        const openCm = jest.fn();
        const go = jest.fn();
        const setUiMode = jest.fn(async () => 'simple');
        const settingsApp = {
            settings: () => currentSettings,
            uiMode: () => 'advanced',
            setUiMode,
            saveSettings: jest.fn((next) => { currentSettings = next; }),
            toast: jest.fn(),
            go,
            openConnectionManager: openCm,
            hasPage: (id) => id === 'api',
            iterateTargets: () => [],
            suggestRuleProviders: () => [],
            source: {
                listAiChoices: async () => ({ connections: [], presets: [], errors: {} }),
                promptInfo: async () => ({ from: 'Built-in', custom: false, text: 'prompt' }),
            },
        };
        const settingsPage = createSettingsPage(settingsApp);
        document.body.appendChild(settingsPage.el);
        settingsPage.show();
        await flush();

        expect(settingsPage.el.textContent).toContain('Interface mode');
        const easyBtn = [...settingsPage.el.querySelectorAll('.wb-setrow .lw-seg-btn')].find(b => b.textContent === 'Easy');
        expect(easyBtn).toBeDefined();
        easyBtn.click();
        expect(setUiMode).toHaveBeenCalledWith('simple');
        const apiBtn = [...settingsPage.el.querySelectorAll('.wb-aux-card button')].find(b => b.textContent.includes('Manage in API Settings'));
        expect(apiBtn).toBeDefined();
        apiBtn.click();
        expect(go).toHaveBeenCalledWith('api');
        expect(openCm).not.toHaveBeenCalled();

        const fallbackSettingsPage = createSettingsPage({ ...settingsApp, hasPage: () => false });
        fallbackSettingsPage.show();
        await flush();
        const cmBtn = [...fallbackSettingsPage.el.querySelectorAll('.wb-aux-card button')].find(b => b.textContent.includes('Open Connection Manager'));
        expect(cmBtn).toBeDefined();
        cmBtn.click();
        expect(openCm).toHaveBeenCalledTimes(1);
        fallbackSettingsPage.destroy();

        const restoreBtn = [...settingsPage.el.querySelectorAll('#wb-rules button')].find(b => b.textContent.includes('Restore 2 ignored'));
        expect(restoreBtn).toBeDefined();
        restoreBtn.click();
        expect(currentSettings.dismissed).toEqual({});
        expect(settingsPage.el.textContent).not.toContain('Restore 2 ignored');
        settingsPage.destroy();

        // Ask page shows all >8 recent sessions and full untruncated request IDs
        const longReqId = 'req_20261210_abcdefghijklmnopqrstuvwxyz_9999';
        const twelveSessions = Array.from({ length: 12 }, (_, idx) => ({
            id: `sess-${idx + 1}`,
            title: `Chat ${idx + 1}`,
            updatedAt: Date.now() - idx * 1000,
            turns: idx === 0
                ? [
                    { role: 'user', text: 'Why?' },
                    { role: 'ai', answer: 'Because.', requestIds: [longReqId] },
                ]
                : [],
        }));
        const askPage = createAskPage({
            settings: () => ({ ask: { sources: {} } }),
            saveSettings: () => {},
            toast: () => {},
            suggestions: () => [],
            snapshot: () => null,
            iterateTargets: () => [],
            history: { subscribe: () => () => {}, list: () => [] },
            sessions: {
                list: async () => twelveSessions,
                get: async (id) => twelveSessions.find(s => s.id === id) || null,
            },
            source: {
                frontendLogCount: () => 0,
                debugLoggingOn: () => true,
                listRequests: async () => [],
            },
        });
        document.body.appendChild(askPage.el);
        await askPage.show();
        const histSelect = askPage.el.querySelector('select.wb-chat-hist');
        // 1 placeholder + all 12 sessions (no .slice(0, 8) cap)
        expect(histSelect.querySelectorAll('option')).toHaveLength(13);
        histSelect.value = 'sess-1';
        histSelect.dispatchEvent(new Event('change'));
        await flush();
        expect(askPage.el.querySelector('.wb-req-link')?.textContent).toBe(longReqId);
        askPage.destroy();

        // activate() hot-enables topbar button immediately & SETTINGS_UPDATED triggers single notify cycle
        const topHolder = document.createElement('div');
        topHolder.id = 'top-settings-holder';
        document.body.appendChild(topHolder);
        const evtHandlers = new Map();
        globalThis.Luker = {
            getContext: () => ({
                translate: (s) => s,
                extensionSettings: { workbench: { entryMode: 'topbar' } },
                eventTypes: { APP_READY: 'APP_READY', SETTINGS_UPDATED: 'SETTINGS_UPDATED' },
                eventSource: {
                    on: (e, fn) => evtHandlers.set(e, fn),
                    off: (e) => evtHandlers.delete(e),
                },
                registerExtensionApi: (_name, api) => { globalThis.__testWbApi = api; },
            }),
        };
        activate();
        expect(document.getElementById('workbench_topbar_drawer')).not.toBeNull();
        let subCount = 0;
        const unsub = globalThis.__testWbApi.subscribe(() => { subCount++; });
        evtHandlers.get('SETTINGS_UPDATED')?.();
        await Promise.resolve();
        expect(subCount).toBe(1);
        unsub();
        delete globalThis.__testWbApi;

        // worldTarget resets launchBookName when applyLaunch({}) is called or non-global scope loads
        const wt = createWorldTarget({
            getContext: () => ({
                characters: [{ avatar: 'a.png', name: 'Alice', data: { extensions: { world: 'CharBook' } } }],
                characterId: 0,
                chatWorldInfo: { globalSelection: [] },
                loadWorldInfo: async (name) => ({ entries: { 0: { uid: 0, comment: name } } }),
            }),
        });
        wt.applyLaunch({ bookName: 'TempLaunchBook' });
        expect((await wt.scopes()).global).toBe(true);
        wt.applyLaunch({});
        expect((await wt.scopes()).global).toBe(false);

        // dock.js syncRunPanelMenuItem lazily subscribes to Workbench API and unsubscribes when replaced or disabled
        const { syncRunPanelMenuItem } = await import('../../public/scripts/run-panel/dock.js');
        const menu = document.createElement('div');
        menu.id = 'extensionsMenu';
        document.body.appendChild(menu);

        let lateWbApi = null;
        const wbSubs = new Set();
        let producerOn = false;
        globalThis.Luker = {
            getContext: () => ({
                accountsEnabled: false,
                settingsReady: true,
                translate: (s) => s,
                getExtensionApi: (name) => (name === 'workbench' ? lateWbApi : null),
            }),
        };

        expect(syncRunPanelMenuItem()).toBe(false);
        expect(wbSubs.size).toBe(0);

        lateWbApi = {
            apiVersion: 1,
            subscribe(fn) {
                wbSubs.add(fn);
                return () => wbSubs.delete(fn);
            },
            getSettingsDefs: () => [{
                id: 'late-producer',
                store: {},
                hooks: { runPanelProducer: () => producerOn },
            }],
        };

        expect(syncRunPanelMenuItem()).toBe(false);
        expect(wbSubs.size).toBe(1);

        producerOn = true;
        for (const fn of wbSubs) fn();
        const runMenuItem = document.getElementById('luker_run_panel_menu_item');
        expect(runMenuItem).not.toBeNull();
        expect(runMenuItem.hidden).toBe(false);

        // Hot-disabling Workbench unsubscribes the stale listener cleanly
        lateWbApi = null;
        syncRunPanelMenuItem();
        expect(wbSubs.size).toBe(0);
    });

    test('text commit controls keep failed drafts across unrelated saves, retry single-line Enter failures, avoid Ctrl+Enter double writes, and block writes after destroy', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const listeners = new Map();
        const emit = (evt) => {
            for (const fn of [...(listeners.get(evt) || [])]) fn();
        };
        globalThis.Luker = {
            getContext: () => ({
                translate: (s) => s,
                eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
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
            }),
        };

        const emitter = createEmitter();
        const data = { title: 'a', note: 'init' };
        const writes = [];
        let failTitle = false;

        const def = {
            apiVersion: 1,
            id: 'commit_edge_guards',
            title: 'Commit Edge Guards',
            store: {
                get: (k) => data[k],
                set: async (k, v) => {
                    writes.push([k, v]);
                    if (k === 'title' && failTitle) throw new Error('rejected');
                    data[k] = v;
                    emitter.emit();
                },
                subscribe: emitter.subscribe,
            },
            groups: [{
                id: 'main',
                title: 'Main',
                fields: [
                    { key: 'title', type: 'text', label: 'Title' },
                    { key: 'note', type: 'textarea', label: 'Note' },
                ],
            }],
        };

        const host = document.createElement('div');
        document.body.appendChild(host);
        const view = renderWorkbenchSettings(def, host, { toast: () => {} });
        const input = host.querySelector('input[type="text"]');
        const textarea = host.querySelector('textarea');

        // 1. Single-line Enter failure preserves draft across unrelated SETTINGS_UPDATED and retries on Enter or blur
        failTitle = true;
        input.focus();
        input.value = 'b';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(input.value).toBe('b');

        // Unrelated global SETTINGS_UPDATED must not overwrite the failed draft
        emit('settings_updated');
        expect(input.value).toBe('b');

        // Retrying Enter without leaving focus commits immediately
        failTitle = false;
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await flush();
        expect(data.title).toBe('b');
        expect(writes.filter(([k]) => k === 'title')).toEqual([['title', 'b'], ['title', 'b']]);

        // Subsequent blur after successful Enter does not duplicate the write
        input.dispatchEvent(new Event('blur'));
        await flush();
        expect(writes.filter(([k]) => k === 'title')).toHaveLength(2);
        emit('settings_updated');

        // 2. Multiline Ctrl+Enter followed by deferred browser change + blur commits once
        textarea.focus();
        textarea.value = 'edited note';
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
        await flush();
        textarea.dispatchEvent(new Event('change', { bubbles: true }));
        textarea.blur();
        await flush();
        expect(writes.filter(([k]) => k === 'note')).toEqual([['note', 'edited note']]);

        // 3. External store update while blurred clears pending persistence so passive focus + blur does not re-write
        data.note = 'external update';
        emitter.emit();
        expect(textarea.value).toBe('external update');
        textarea.focus();
        textarea.blur();
        await flush();
        expect(writes.filter(([k]) => k === 'note')).toHaveLength(1);

        // 4. Destroy prevents subsequent blur/change events from writing to store
        const totalBeforeDestroy = writes.length;
        textarea.focus();
        textarea.value = 'after destroy';
        view.destroy();
        textarea.dispatchEvent(new Event('change', { bubbles: true }));
        textarea.dispatchEvent(new Event('blur'));
        await flush();
        expect(writes).toHaveLength(totalBeforeDestroy);
    });
});
