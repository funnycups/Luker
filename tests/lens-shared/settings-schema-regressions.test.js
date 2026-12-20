/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createEmitter, validateSettingsDef } from '../../public/scripts/lens-shared/settings-schema/core.js';
import { renderNativeEntry, renderNativeSettings } from '../../public/scripts/lens-shared/settings-schema/native.js';
import { renderWorkbenchSettings } from '../../public/scripts/lens-shared/settings-schema/workbench.js';
import { isGroupedPresetSelectActive } from '../../public/scripts/lens-shared/grouped-preset-select.js';
import { isLukerSelectActive } from '../../public/scripts/lens-shared/select.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('settings-schema platform regressions (preset groups, non-truncating errors, live slider/regex)', () => {
    let listeners;
    let presets;
    let groups;

    function emit(evt, payload) {
        for (const fn of [...(listeners.get(evt) || [])]) fn(payload);
    }

    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        listeners = new Map();
        presets = ['ActiveMain', 'LoosePreset', 'GroupedPreset'];
        groups = [
            { id: 'g-top', name: 'RP', parentId: null, presets: [] },
            { id: 'g-sub', name: 'Fantasy', parentId: 'g-top', presets: ['GroupedPreset'] },
        ];
        if (!globalThis.CSS) globalThis.CSS = {};
        if (typeof globalThis.CSS.escape !== 'function') {
            globalThis.CSS.escape = (s) => String(s);
        }
        globalThis.Luker = {
            getContext: () => ({
                translate: (s) => String(s ?? ''),
                eventTypes: {
                    PRESET_CHANGED: 'preset_changed',
                    PRESET_GROUPS_CHANGED: 'preset_groups_changed',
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
                    getGroups: (api = 'openai') => (api === 'openai' ? JSON.parse(JSON.stringify(groups)) : []),
                },
                getPresetManager: (api = 'openai') => (api === 'openai'
                    ? { getAllPresets: () => [...presets] }
                    : null),
            }),
        };
    });

    afterEach(() => {
        document.body.innerHTML = '';
        delete globalThis.Luker;
        jest.restoreAllMocks();
    });

    test('1. both workbench and native renderers enhance preset-ref with collapsible preset groups and dynamic builtin functions', async () => {
        const emitter = createEmitter();
        const data = {
            mode: 'loop',
            nodePreset: '',
            plainPreset: 'GroupedPreset',
        };
        const def = {
            apiVersion: 1,
            id: 'test_grouped_schema',
            title: 'Grouped Schema',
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
                title: 'Presets',
                fields: [
                    {
                        key: 'mode',
                        type: 'select',
                        label: 'Mode',
                        options: [
                            { value: 'loop', label: 'Loop' },
                            { value: 'director', label: 'Director' },
                        ],
                    },
                    {
                        key: 'nodePreset',
                        type: 'preset-ref',
                        label: 'Node preset',
                        builtin: (s) => (s.mode === 'director' ? 'agent-director' : 'plugin-only'),
                    },
                    {
                        key: 'plainPreset',
                        type: 'preset-ref',
                        label: 'Plain preset',
                    },
                ],
            }],
        };

        expect(validateSettingsDef(def)).toEqual({ ok: true, errors: [] });

        // Workbench renderer
        const wbHost = document.createElement('div');
        wbHost.className = 'wbench';
        document.body.appendChild(wbHost);
        const wbView = renderWorkbenchSettings(def, wbHost, { toast: () => {} });

        const wbNodeTrigger = wbHost.querySelector('[data-field-key="nodePreset"] .luker-gpselect-trigger');
        const wbPlainTrigger = wbHost.querySelector('[data-field-key="plainPreset"] .luker-gpselect-trigger');
        expect(wbNodeTrigger).not.toBeNull();
        expect(wbPlainTrigger).not.toBeNull();
        expect(wbNodeTrigger.textContent).toContain('plugin-only');

        // Switch mode -> dynamic builtin label updates to agent-director
        await def.store.set('mode', 'director');
        expect(wbNodeTrigger.textContent).toContain('agent-director');

        // Open grouped dropdown -> nested group headers & items render, and active picker resists external refresh
        wbNodeTrigger.click();
        const wbSelect = wbHost.querySelector('[data-field-key="nodePreset"] select');
        expect(isGroupedPresetSelectActive(wbSelect)).toBe(true);
        const openPanel = document.querySelector('.luker-gpselect-panel');
        expect(openPanel).not.toBeNull();
        expect(openPanel.textContent).toContain('RP');

        presets.push('SilentImportedPreset');
        emit('preset_groups_changed');
        // Still open while user is interacting
        expect(isGroupedPresetSelectActive(wbSelect)).toBe(true);

        // Close and re-open -> freshly imported preset appears
        wbNodeTrigger.click();
        expect(isGroupedPresetSelectActive(wbSelect)).toBe(false);
        wbView.refresh();
        expect([...wbSelect.options].map(o => o.value)).toContain('SilentImportedPreset');

        wbView.destroy();
        expect(document.querySelector('.luker-gpselect-panel')).toBeNull();

        // Native renderer
        const nativeHost = document.createElement('div');
        document.body.appendChild(nativeHost);
        const nativeView = renderNativeSettings(def, nativeHost);
        const nativeTrigger = nativeHost.querySelector('[data-field-key="nodePreset"] .luker-gpselect-trigger');
        expect(nativeTrigger).not.toBeNull();
        expect(nativeTrigger.textContent).toContain('agent-director');
        nativeView.destroy();
    });

    test('2. error tones, live input validation, live slider commit + formatDisplay, and non-truncating desc CSS work in both renderers', async () => {
        const nativeCss = fs.readFileSync(
            path.join(repoRoot, 'public/scripts/lens-shared/settings-schema/native.css'),
            'utf8',
        );
        const wbCss = fs.readFileSync(
            path.join(repoRoot, 'public/scripts/lens-shared/settings-schema/workbench.css'),
            'utf8',
        );
        const extractBlock = (css, selector) => {
            const idx = css.indexOf(selector);
            expect(idx).toBeGreaterThanOrEqual(0);
            return css.slice(idx, css.indexOf('}', idx) + 1);
        };
        expect(extractBlock(nativeCss, '.lns-root .lns-desc {')).not.toContain('text-overflow: ellipsis');
        expect(extractBlock(wbCss, '.lss-desc {')).not.toContain('text-overflow: ellipsis');

        const emitter = createEmitter();
        const data = { rate: 1, pattern: 'valid.*' };
        let statusFailed = true;
        const commits = [];

        const def = {
            apiVersion: 1,
            id: 'test_ux_schema',
            title: 'UX Schema',
            status: () => (statusFailed ? 'Provider HTTP 502 Bad Gateway from upstream TTS backend' : 'Ready'),
            statusTone: () => (statusFailed ? 'error' : ''),
            store: {
                get: (k) => data[k],
                set: async (k, v) => {
                    commits.push([k, v]);
                    data[k] = v;
                    emitter.emit();
                },
                subscribe: emitter.subscribe,
            },
            groups: [{
                id: 'g1',
                title: 'Controls',
                fields: [
                    {
                        key: 'rate',
                        type: 'slider',
                        label: 'Playback rate',
                        min: 0.25,
                        max: 3,
                        step: 0.05,
                        liveCommit: true,
                        formatDisplay: (v) => Number(v).toFixed(2),
                    },
                    {
                        key: 'pattern',
                        type: 'text',
                        label: 'Regex pattern',
                        validateInput: (raw) => {
                            try {
                                if (raw) new RegExp(raw);
                                return '';
                            } catch {
                                return 'Invalid regex pattern.';
                            }
                        },
                        describe: (s) => {
                            try {
                                if (s.pattern) new RegExp(s.pattern);
                                return '';
                            } catch {
                                return 'Invalid regex pattern.';
                            }
                        },
                        describeTone: (s) => {
                            try {
                                if (s.pattern) new RegExp(s.pattern);
                                return '';
                            } catch {
                                return 'error';
                            }
                        },
                    },
                ],
            }],
        };

        expect(validateSettingsDef(def)).toEqual({ ok: true, errors: [] });

        for (const mode of ['workbench', 'native']) {
            commits.length = 0;
            data.rate = 1;
            data.pattern = 'valid.*';
            statusFailed = true;

            const host = document.createElement('div');
            document.body.appendChild(host);
            const view = mode === 'workbench'
                ? renderWorkbenchSettings(def, host, { toast: () => {} })
                : renderNativeSettings(def, host, { open: true });

            const statusEl = host.querySelector(mode === 'workbench' ? '.lss-status' : '.lns-status');
            expect(statusEl.classList.contains('is-error')).toBe(true);

            const numInput = host.querySelector('[data-field-key="rate"] input[type="number"]');
            const rangeInput = host.querySelector('[data-field-key="rate"] input[type="range"]');
            expect(numInput.value).toBe('1.00');

            // Dragging range slider commits immediately on `input` and formats number display to 2 decimals
            rangeInput.value = '1.25';
            rangeInput.dispatchEvent(new Event('input', { bubbles: true }));
            await flush();
            expect(commits).toContainEqual(['rate', 1.25]);
            expect(numInput.value).toBe('1.25');

            // Typing invalid regex immediately turns field description red before blur/commit
            const patInput = host.querySelector('[data-field-key="pattern"] input[type="text"]');
            const patDesc = host.querySelector(`[data-field-key="pattern"] .${mode === 'workbench' ? 'lss-desc' : 'lns-desc'}`);
            patInput.focus();
            patInput.value = '[unclosed';
            patInput.dispatchEvent(new Event('input', { bubbles: true }));
            expect(patDesc.textContent).toBe('Invalid regex pattern.');
            expect(patDesc.classList.contains('is-error')).toBe(true);

            // Even when persisted store value is invalid, typing a valid draft clears the red error immediately before blur
            data.pattern = '[persisted-broken';
            view.refresh();
            patInput.focus();
            patInput.value = 'fixed.*';
            patInput.dispatchEvent(new Event('input', { bubbles: true }));
            expect(patDesc.classList.contains('is-error')).toBe(false);
            expect(patDesc.textContent).toBe('');

            view.destroy();
        }

        // Native collapsed entry row also reflects def.statusTone
        statusFailed = true;
        const entryHost = document.createElement('div');
        document.body.appendChild(entryHost);
        const entryView = renderNativeEntry(def, entryHost, () => {});
        expect(entryHost.querySelector('.lns-status').classList.contains('is-error')).toBe(true);
        entryView.destroy();
    });

    test('3. both workbench and native renderers enhance select and connection-profile fields with luker-select and guard active dropdowns', async () => {
        let profiles = [
            { id: 'p1', name: 'Fast Aux' },
            { id: 'p2', name: 'Deep Model' },
        ];
        globalThis.Luker = {
            getContext: () => ({
                translate: (s) => String(s ?? ''),
                eventTypes: {
                    PRESET_CHANGED: 'preset_changed',
                    PRESET_GROUPS_CHANGED: 'preset_groups_changed',
                    SETTINGS_UPDATED: 'settings_updated',
                    CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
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
                connectionProfiles: {
                    list: () => profiles.map(p => ({ ...p })),
                },
                presets: {
                    list: () => presets.map(name => ({ collection: 'openai', name })),
                    getGroups: () => [],
                },
                getPresetManager: () => ({ getAllPresets: () => [...presets] }),
            }),
        };

        const emitter = createEmitter();
        const data = {
            mode: 'loop',
            apiProfile: 'Fast Aux',
        };
        const def = {
            apiVersion: 1,
            id: 'test_plain_select_luker',
            title: 'Plain Select Schema',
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
                title: 'Routing',
                fields: [
                    {
                        key: 'mode',
                        type: 'select',
                        label: 'Mode',
                        options: [
                            { value: 'loop', label: 'Loop' },
                            { value: 'spec', label: 'Spec' },
                        ],
                    },
                    {
                        key: 'apiProfile',
                        type: 'connection-profile',
                        label: 'Connection profile',
                    },
                ],
            }],
        };

        for (const mode of ['workbench', 'native']) {
            profiles = [
                { id: 'p1', name: 'Fast Aux' },
                { id: 'p2', name: 'Deep Model' },
            ];
            data.mode = 'loop';
            data.apiProfile = 'Fast Aux';
            const host = document.createElement('div');
            if (mode === 'workbench') host.className = 'wbench';
            document.body.appendChild(host);
            const view = mode === 'workbench'
                ? renderWorkbenchSettings(def, host, { toast: () => {} })
                : renderNativeSettings(def, host, { open: true });

            const modeWrap = host.querySelector('[data-field-key="mode"] .luker-select');
            const connWrap = host.querySelector('[data-field-key="apiProfile"] .luker-select');
            expect(modeWrap).not.toBeNull();
            expect(connWrap).not.toBeNull();

            const connSelect = connWrap.querySelector('select');
            const connTrigger = connWrap.querySelector('.luker-select-trigger');
            expect(connTrigger.textContent).toContain('Fast Aux');

            // Open connection dropdown -> active guard prevents repaint clobber
            connTrigger.click();
            expect(isLukerSelectActive(connSelect)).toBe(true);
            expect(document.querySelector('.luker-select-panel')).not.toBeNull();

            profiles.push({ id: 'p3', name: 'Brand New' });
            emit('connection_profile_updated');
            expect(isLukerSelectActive(connSelect)).toBe(true);
            expect([...connSelect.options].map(o => o.value)).not.toContain('Brand New');

            // Close -> refresh picks up new option
            connTrigger.click();
            expect(isLukerSelectActive(connSelect)).toBe(false);
            view.refresh();
            expect([...connSelect.options].map(o => o.value)).toContain('Brand New');

            view.destroy();
            expect(document.querySelector('.luker-select-panel')).toBeNull();
        }
    });
});
