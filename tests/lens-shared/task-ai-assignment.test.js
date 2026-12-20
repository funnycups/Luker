/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { BUILTIN_PRESET_REFS } from '../../public/scripts/lib/builtin-presets.js';
import {
    readTaskAiAssignment,
    resolveTaskAiForRole,
    writeTaskAiAssignment,
} from '../../public/scripts/lens-shared/model/task-ai-assignment.js';
import { getTaskAiAssignment, getWorkbenchApi } from '../../public/scripts/lens-shared/workbench-api.js';
import { mountExtensionSettings, renderNativeSettings } from '../../public/scripts/lens-shared/settings-schema/index.js';
import { fieldChoices } from '../../public/scripts/lens-shared/settings-schema/sources.js';
import { loadPrefs, savePrefs } from '../../public/scripts/lens-shared/prefs.js';

describe('platform task AI assignment and native drawer controls without Workbench runtime', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '<div id="extensions_settings2"></div>';
        globalThis.localStorage?.clear?.();
        if (!globalThis.CSS) globalThis.CSS = {};
        if (typeof globalThis.CSS.escape !== 'function') {
            globalThis.CSS.escape = (s) => String(s);
        }
    });

    afterEach(() => {
        delete globalThis.Luker;
        delete globalThis.toastr;
        globalThis.localStorage?.clear?.();
        jest.restoreAllMocks();
    });

    test('reads, migrates, writes, and resolves task AI assignments when Workbench extension is disabled', () => {
        const saveSettingsDebounced = jest.fn();
        const ctx = {
            extensionSettings: {
                connectionManager: {
                    auxiliaryProfile: 'GlobalAuxConn',
                    auxiliaryPreset: 'GlobalAuxPreset',
                },
                character_editor_assistant: {
                    requestApiPresetName: 'LegacyCardConn',
                    requestLlmPresetName: 'LegacyCardPreset',
                    lorebookSyncApiPresetName: 'LegacyWorldConn',
                    lorebookSyncLlmPresetName: 'LegacyWorldPreset',
                },
            },
            getExtensionApi: () => null,
            saveSettingsDebounced,
        };

        expect(getWorkbenchApi(ctx)).toBeNull();

        const cardAssign = readTaskAiAssignment('card', ctx);
        expect(cardAssign).toEqual({
            connection: 'LegacyCardConn',
            preset: 'LegacyCardPreset',
            defaultConnection: '',
            defaultPreset: '',
        });
        expect(getTaskAiAssignment('world', ctx)).toEqual({
            connection: 'LegacyWorldConn',
            preset: 'LegacyWorldPreset',
            defaultConnection: '',
            defaultPreset: '',
        });
        expect(ctx.extensionSettings.character_editor_assistant).toEqual({});
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);

        writeTaskAiAssignment('default', { connection: 'SharedConn', preset: 'SharedPreset' }, ctx);
        writeTaskAiAssignment('memory', { connection: 'MemConn' }, ctx);

        expect(readTaskAiAssignment('memory', ctx)).toEqual({
            connection: 'MemConn',
            preset: '',
            defaultConnection: 'SharedConn',
            defaultPreset: 'SharedPreset',
        });

        const resolvedMemory = resolveTaskAiForRole('memory', {}, ctx);
        expect(resolvedMemory).toMatchObject({
            apiPresetName: 'MemConn',
            llmPresetName: 'SharedPreset',
        });

        writeTaskAiAssignment('default', { connection: '', preset: '' }, ctx);
        const resolvedOrch = resolveTaskAiForRole('orch', {}, ctx);
        expect(resolvedOrch).toMatchObject({
            apiPresetName: 'GlobalAuxConn',
            llmPresetName: 'GlobalAuxPreset',
        });

        ctx.extensionSettings.connectionManager = {};
        const resolvedBuiltin = resolveTaskAiForRole('preset', {}, ctx);
        expect(resolvedBuiltin).toMatchObject({
            apiPresetName: '',
            llmPresetName: BUILTIN_PRESET_REFS.pluginOnly,
        });
    });

    test('renders task AI connection and preset dropdowns in native extension settings when Workbench is disabled', () => {
        const saveSettingsDebounced = jest.fn();
        const ctx = {
            extensionSettings: {
                workbench: {
                    ai: {
                        default: { connection: 'SharedConn', preset: '' },
                        memory: { connection: 'ConnAlpha', preset: 'PresetOne' },
                        memory_graph: { connection: '', preset: '' },
                    },
                },
            },
            connectionProfiles: {
                list: () => [{ name: 'ConnAlpha' }, { name: 'ConnBeta' }],
            },
            getPresetManager: (api) => (api === 'openai'
                ? { getAllPresets: () => ['PresetOne', 'PresetTwo'] }
                : null),
            getExtensionApi: () => null,
            saveSettingsDebounced,
        };
        globalThis.Luker = { getContext: () => ctx };

        const def = {
            apiVersion: 1,
            id: 'memory-graph',
            extension: 'memory-graph',
            title: 'Memory Graph',
            store: {
                get: () => true,
                set: () => {},
            },
            groups: [{
                id: 'general',
                title: 'General',
                fields: [{ key: 'enabled', type: 'toggle', label: 'Enabled' }],
            }],
        };

        const mounted = mountExtensionSettings(def, { host: '#extensions_settings2', id: 'mg_native_test', ctx });
        expect(mounted.mode).toBe('native');

        const host = document.querySelector('#mg_native_test');
        const memConnSelect = host.querySelector('select[data-task-ai-target="memory"][data-task-ai-field="connection"]');
        const memPresetSelect = host.querySelector('select[data-task-ai-target="memory"][data-task-ai-field="preset"]');
        const graphConnSelect = host.querySelector('select[data-task-ai-target="memory_graph"][data-task-ai-field="connection"]');
        const graphPresetSelect = host.querySelector('select[data-task-ai-target="memory_graph"][data-task-ai-field="preset"]');

        expect(memConnSelect).not.toBeNull();
        expect(memPresetSelect).not.toBeNull();
        expect(graphConnSelect).not.toBeNull();
        expect(graphPresetSelect).not.toBeNull();

        expect(memConnSelect.value).toBe('ConnAlpha');
        expect(memPresetSelect.value).toBe('PresetOne');
        expect(memConnSelect.parentElement.querySelector('.luker-select-trigger')).not.toBeNull();
        expect(memPresetSelect.parentElement.querySelector('.luker-gpselect-trigger')).not.toBeNull();

        graphConnSelect.value = 'ConnBeta';
        graphConnSelect.dispatchEvent(new Event('change', { bubbles: true }));
        graphPresetSelect.value = 'PresetTwo';
        graphPresetSelect.dispatchEvent(new Event('change', { bubbles: true }));

        expect(ctx.extensionSettings.workbench.ai.memory_graph).toEqual({
            connection: 'ConnBeta',
            preset: 'PresetTwo',
        });
        expect(saveSettingsDebounced).toHaveBeenCalled();

        mounted.destroy();
    });

    test('supports explicit def.aiTargets declaration and def.aiTargets = false opt-out in renderNativeSettings', () => {
        const ctx = {
            extensionSettings: {},
            connectionProfiles: { list: () => [{ name: 'ConnA' }] },
            getPresetManager: () => ({ getAllPresets: () => ['PresetA'] }),
            getExtensionApi: (name) => (name === 'workbench' ? { apiVersion: 1, open: () => {} } : null),
            saveSettingsDebounced: jest.fn(),
        };
        globalThis.Luker = { getContext: () => ctx };

        const customDef = {
            apiVersion: 1,
            id: 'custom_ext',
            title: 'Custom',
            aiTargets: ['card', { id: 'world', label: 'Lorebook AI' }],
            store: { get: () => false, set: () => {} },
            groups: [{ id: 'g', title: 'G', fields: [{ key: 'on', type: 'toggle', label: 'On' }] }],
        };
        const view = renderNativeSettings(customDef, '#extensions_settings2', { id: 'custom_ai_block', open: true });
        expect(view.el.querySelector('select[data-task-ai-target="card"][data-task-ai-field="connection"]')).not.toBeNull();
        expect(view.el.querySelector('select[data-task-ai-target="world"][data-task-ai-field="preset"]')).not.toBeNull();
        expect(view.el.textContent).toContain('Lorebook AI');
        view.destroy();

        const optOutDef = {
            ...customDef,
            id: 'orchestrator',
            extension: 'orchestrator',
            aiTargets: false,
        };
        const optOutView = renderNativeSettings(optOutDef, '#extensions_settings2', { id: 'optout_block', open: true });
        expect(optOutView.el.querySelector('select[data-task-ai-target]')).toBeNull();
        optOutView.destroy();
    });

    test('filters workbench-only AI slots when Workbench is disabled and exposes shared default reset action', () => {
        const saveSettingsDebounced = jest.fn();
        const ctx = {
            extensionSettings: {
                workbench: {
                    ai: {
                        default: { connection: 'LegacySharedConn', preset: 'LegacySharedPreset' },
                        card: { connection: '', preset: '' },
                    },
                },
            },
            connectionProfiles: { list: () => [{ name: 'LegacySharedConn' }] },
            getPresetManager: () => ({ getAllPresets: () => ['LegacySharedPreset'] }),
            getExtensionApi: () => null,
            saveSettingsDebounced,
        };
        globalThis.Luker = { getContext: () => ctx };

        // Pure workbench-only extension (CPA -> preset) renders no task AI group when Workbench is disabled
        const cpaDef = {
            apiVersion: 1,
            id: 'completion-preset-assistant',
            extension: 'completion-preset-assistant',
            title: 'CPA',
            store: { get: () => false, set: () => {} },
            groups: [{ id: 'g', title: 'G', fields: [{ key: 'on', type: 'toggle', label: 'On' }] }],
        };
        const cpaView = renderNativeSettings(cpaDef, '#extensions_settings2', { id: 'cpa_native_block', open: true });
        expect(cpaView.el.querySelector('[data-group-id="task_ai_assignment"]')).toBeNull();
        cpaView.destroy();

        // CEA (card + world) keeps card, drops workbench-only world, and surfaces shared default reset
        const ceaDef = {
            apiVersion: 1,
            id: 'character-editor-assistant',
            extension: 'character-editor-assistant',
            title: 'CEA',
            store: { get: () => false, set: () => {} },
            groups: [{ id: 'g', title: 'G', fields: [{ key: 'on', type: 'toggle', label: 'On' }] }],
        };
        const ceaView = renderNativeSettings(ceaDef, '#extensions_settings2', { id: 'cea_native_block', open: true });
        expect(ceaView.el.querySelector('select[data-task-ai-target="card"][data-task-ai-field="connection"]')).not.toBeNull();
        expect(ceaView.el.querySelector('select[data-task-ai-target="world"]')).toBeNull();

        const resetRow = ceaView.el.querySelector('[data-field-key="taskAi.default.reset"]');
        const resetBtn = ceaView.el.querySelector('[data-task-ai-reset-shared-default="true"]');
        expect(resetRow.hidden).toBe(false);
        expect(resetRow.textContent).toContain('LegacySharedConn');
        expect(resetRow.textContent).toContain('LegacySharedPreset');

        resetBtn.click();
        expect(ctx.extensionSettings.workbench.ai.default).toEqual({ connection: '', preset: '' });
        expect(resetRow.hidden).toBe(true);
        ceaView.destroy();
    });

    test('sources and prefs surface errors instead of silently swallowing or clobbering corrupted data', () => {
        globalThis.Luker = {
            getContext: () => ({
                connectionProfiles: {
                    list: () => { throw new Error('profiles broken'); },
                },
            }),
        };
        expect(() => fieldChoices({ key: 'conn', type: 'connection-profile', label: 'Conn' }, {})).toThrow('profiles broken');

        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const toastErr = jest.fn();
        globalThis.toastr = { error: toastErr };
        globalThis.localStorage.setItem('workbench.prefs.v1', '{corrupted-json');

        expect(loadPrefs()).toEqual({});
        expect(errSpy).toHaveBeenCalled();

        expect(savePrefs({ theme: 'dark' })).toBeNull();
        expect(globalThis.localStorage.getItem('workbench.prefs.v1')).toBe('{corrupted-json');
    });
});
