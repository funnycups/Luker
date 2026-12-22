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

        const studioAssign = readTaskAiAssignment('card-app-studio', ctx);
        expect(studioAssign).toEqual({
            connection: 'LegacyCardConn',
            preset: 'LegacyCardPreset',
            defaultConnection: '',
            defaultPreset: '',
        });
        expect(getTaskAiAssignment('card-app-studio', ctx)).toEqual({
            connection: 'LegacyCardConn',
            preset: 'LegacyCardPreset',
            defaultConnection: '',
            defaultPreset: '',
        });
        expect(ctx.extensionSettings.character_editor_assistant).toEqual({});
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);

        writeTaskAiAssignment('default', { connection: 'SharedConn', preset: 'SharedPreset' }, ctx);
        writeTaskAiAssignment('ask', { connection: 'AskConn' }, ctx);

        expect(readTaskAiAssignment('ask', ctx)).toEqual({
            connection: 'AskConn',
            preset: '',
            defaultConnection: 'SharedConn',
            defaultPreset: 'SharedPreset',
        });

        const resolvedAsk = resolveTaskAiForRole('ask', {}, ctx);
        expect(resolvedAsk).toMatchObject({
            apiPresetName: 'AskConn',
            llmPresetName: 'SharedPreset',
        });

        writeTaskAiAssignment('default', { connection: '', preset: '' }, ctx);
        const resolvedDefault = resolveTaskAiForRole('default', {}, ctx);
        expect(resolvedDefault).toMatchObject({
            apiPresetName: 'GlobalAuxConn',
            llmPresetName: 'GlobalAuxPreset',
        });

        ctx.extensionSettings.connectionManager = {};
        const resolvedBuiltin = resolveTaskAiForRole('default', {}, ctx);
        expect(resolvedBuiltin).toMatchObject({
            apiPresetName: '',
            llmPresetName: BUILTIN_PRESET_REFS.pluginOnly,
        });
    });

    test('renders card-app-studio dropdowns in native CardApp settings and omits retired iteration slots on other plugins', () => {
        const saveSettingsDebounced = jest.fn();
        const ctx = {
            extensionSettings: {
                workbench: {
                    ai: {
                        default: { connection: 'SharedConn', preset: '' },
                        'card-app-studio': { connection: 'ConnAlpha', preset: 'PresetOne' },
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

        const cardAppDef = {
            apiVersion: 1,
            id: 'card-app',
            extension: 'card-app',
            title: 'CardApp',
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

        const mounted = mountExtensionSettings(cardAppDef, { host: '#extensions_settings2', id: 'ca_native_test', ctx });
        expect(mounted.mode).toBe('native');

        const host = document.querySelector('#ca_native_test');
        expect(host.querySelector('[data-group-id="task_ai_assignment"] .lns-group-title')?.textContent).toBe('CardApp Studio');
        const studioConnSelect = host.querySelector('select[data-task-ai-target="card-app-studio"][data-task-ai-field="connection"]');
        const studioPresetSelect = host.querySelector('select[data-task-ai-target="card-app-studio"][data-task-ai-field="preset"]');

        expect(studioConnSelect).not.toBeNull();
        expect(studioPresetSelect).not.toBeNull();
        expect(studioConnSelect.value).toBe('ConnAlpha');
        expect(studioPresetSelect.value).toBe('PresetOne');
        expect(studioConnSelect.parentElement.querySelector('.luker-select-trigger')).not.toBeNull();
        expect(studioPresetSelect.parentElement.querySelector('.luker-gpselect-trigger')).not.toBeNull();

        studioConnSelect.value = 'ConnBeta';
        studioConnSelect.dispatchEvent(new Event('change', { bubbles: true }));
        studioPresetSelect.value = 'PresetTwo';
        studioPresetSelect.dispatchEvent(new Event('change', { bubbles: true }));

        expect(ctx.extensionSettings.workbench.ai['card-app-studio']).toEqual({
            connection: 'ConnBeta',
            preset: 'PresetTwo',
        });
        expect(saveSettingsDebounced).toHaveBeenCalled();

        mounted.destroy();

        for (const extId of ['memory-graph', 'orchestrator', 'stable-diffusion']) {
            const retiredView = renderNativeSettings({
                apiVersion: 1,
                id: extId,
                extension: extId,
                title: extId,
                store: { get: () => true, set: () => {} },
                groups: [{ id: 'g', title: 'G', fields: [{ key: 'on', type: 'toggle', label: 'On' }] }],
            }, '#extensions_settings2', { id: `retired_${extId}`, open: true });
            expect(retiredView.el.querySelector('[data-group-id="task_ai_assignment"]')).toBeNull();
            retiredView.destroy();
        }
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
            aiTargets: ['ask', { id: 'card-app-studio', label: 'Studio AI' }],
            store: { get: () => false, set: () => {} },
            groups: [{ id: 'g', title: 'G', fields: [{ key: 'on', type: 'toggle', label: 'On' }] }],
        };
        const view = renderNativeSettings(customDef, '#extensions_settings2', { id: 'custom_ai_block', open: true });
        expect(view.el.querySelector('[data-group-id="task_ai_assignment"] .lns-group-title')?.textContent).toBe('AI model & preset');
        expect(view.el.querySelector('select[data-task-ai-target="ask"][data-task-ai-field="connection"]')).not.toBeNull();
        expect(view.el.querySelector('select[data-task-ai-target="card-app-studio"][data-task-ai-field="preset"]')).not.toBeNull();
        expect(view.el.textContent).toContain('Studio AI');
        view.destroy();

        const optOutDef = {
            ...customDef,
            id: 'card-app',
            extension: 'card-app',
            aiTargets: false,
        };
        const optOutView = renderNativeSettings(optOutDef, '#extensions_settings2', { id: 'optout_block', open: true });
        expect(optOutView.el.querySelector('select[data-task-ai-target]')).toBeNull();
        optOutView.destroy();
    });

    test('keeps card-app-studio native controls and exposes shared default reset action when Workbench is disabled', () => {
        const saveSettingsDebounced = jest.fn();
        const ctx = {
            extensionSettings: {
                workbench: {
                    ai: {
                        default: { connection: 'LegacySharedConn', preset: 'LegacySharedPreset' },
                        'card-app-studio': { connection: '', preset: '' },
                    },
                },
            },
            connectionProfiles: { list: () => [{ name: 'LegacySharedConn' }] },
            getPresetManager: () => ({ getAllPresets: () => ['LegacySharedPreset'] }),
            getExtensionApi: () => null,
            saveSettingsDebounced,
        };
        globalThis.Luker = { getContext: () => ctx };

        const cardAppDef = {
            apiVersion: 1,
            id: 'card-app',
            extension: 'card-app',
            title: 'CardApp',
            store: { get: () => false, set: () => {} },
            groups: [{ id: 'g', title: 'G', fields: [{ key: 'on', type: 'toggle', label: 'On' }] }],
        };
        const cardAppView = renderNativeSettings(cardAppDef, '#extensions_settings2', { id: 'cardapp_native_block', open: true });
        expect(cardAppView.el.querySelector('select[data-task-ai-target="card-app-studio"][data-task-ai-field="connection"]')).not.toBeNull();

        const resetRow = cardAppView.el.querySelector('[data-field-key="taskAi.default.reset"]');
        const resetBtn = cardAppView.el.querySelector('[data-task-ai-reset-shared-default="true"]');
        expect(resetRow.hidden).toBe(false);
        expect(resetRow.textContent).toContain('LegacySharedConn');
        expect(resetRow.textContent).toContain('LegacySharedPreset');

        resetBtn.click();
        expect(ctx.extensionSettings.workbench.ai.default).toEqual({ connection: '', preset: '' });
        expect(resetRow.hidden).toBe(true);
        cardAppView.destroy();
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

    test('clearing card-app-studio after migrating legacy workbench.ai.card stays empty', () => {
        const ctx = {
            extensionSettings: {
                workbench: {
                    ai: {
                        card: { connection: 'LegacyCardConn', preset: 'LegacyCardPreset' },
                    },
                },
            },
            saveSettingsDebounced: jest.fn(),
        };

        expect(readTaskAiAssignment('card-app-studio', ctx)).toMatchObject({
            connection: 'LegacyCardConn',
            preset: 'LegacyCardPreset',
        });

        const cleared = writeTaskAiAssignment('card-app-studio', { connection: '', preset: '' }, ctx);
        expect(cleared).toMatchObject({ connection: '', preset: '' });
        expect(ctx.extensionSettings.workbench.ai.card).toBeUndefined();
    });
});
