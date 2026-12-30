// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { BUILTIN_PRESET_REFS } from '../../public/scripts/lib/builtin-presets.js';
import {
    readTaskAiAssignment,
    resolveTaskAiForRole,
    writeTaskAiAssignment,
} from '../../public/scripts/lens-shared/model/task-ai-assignment.js';
import { getTaskAiAssignment, getWorkbenchApi } from '../../public/scripts/lens-shared/workbench-api.js';
import { fieldChoices } from '../../public/scripts/lens-shared/settings-schema/sources.js';
import { loadPrefs, savePrefs } from '../../public/scripts/lens-shared/prefs.js';

function createMemoryStorage() {
    const store = new Map();
    return {
        get length() {
            return store.size;
        },
        key(index) {
            return [...store.keys()][index] ?? null;
        },
        getItem(key) {
            const k = String(key);
            return store.has(k) ? store.get(k) : null;
        },
        setItem(key, value) {
            store.set(String(key), String(value));
        },
        removeItem(key) {
            store.delete(String(key));
        },
        clear() {
            store.clear();
        },
    };
}

describe('platform task AI assignment and native drawer controls without Workbench runtime', () => {
    let hadLocalStorage = false;
    let prevLocalStorageDescriptor;

    beforeEach(() => {
        hadLocalStorage = Object.prototype.hasOwnProperty.call(globalThis, 'localStorage');
        prevLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
        Object.defineProperty(globalThis, 'localStorage', {
            value: createMemoryStorage(),
            configurable: true,
            writable: true,
            enumerable: true,
        });
    });

    afterEach(() => {
        delete globalThis.Luker;
        delete globalThis.toastr;
        if (hadLocalStorage && prevLocalStorageDescriptor) {
            Object.defineProperty(globalThis, 'localStorage', prevLocalStorageDescriptor);
        } else {
            delete globalThis.localStorage;
        }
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
