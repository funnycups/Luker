// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, afterEach } from '@jest/globals';
import { resolveAiField, resolveAiRow } from '../../public/scripts/extensions/workbench/model/ai-source.js';
import { aiTarget } from '../../public/scripts/extensions/workbench/source-luker.js';
import { BUILTIN_PRESET_REFS, CURRENT_PRESET_SENTINEL } from '../../public/scripts/lib/builtin-presets.js';

describe('workbench AI source resolution', () => {
    afterEach(() => {
        delete globalThis.Luker;
    });

    test('a per-target value wins over plugin, shared and fallback', () => {
        expect(resolveAiField({
            own: 'OwnPreset',
            native: 'PluginPreset',
            shared: 'SharedPreset',
            fallback: { scope: 'current' },
        })).toEqual({ scope: 'target', value: 'OwnPreset' });
    });

    test('falls back to the plugin setting when the target is empty', () => {
        expect(resolveAiField({
            native: 'PluginPreset',
            shared: 'SharedPreset',
            fallback: { scope: 'current' },
        })).toEqual({ scope: 'plugin', value: 'PluginPreset' });
    });

    test('falls back to the shared setting when target and plugin are empty', () => {
        expect(resolveAiField({
            shared: 'SharedPreset',
            fallback: { scope: 'current' },
        })).toEqual({ scope: 'shared', value: 'SharedPreset' });
    });

    test('returns builtin or current fallback when nothing is selected', () => {
        expect(resolveAiField({
            fallback: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        })).toEqual({ scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly });
        expect(resolveAiField({ fallback: { scope: 'current' } }))
            .toEqual({ scope: 'current', value: '' });
    });

    test('returns null when there is no value and no fallback', () => {
        expect(resolveAiField({})).toBeNull();
    });

    test('resolves connection and preset independently', () => {
        expect(resolveAiRow({
            own: { connection: 'OwnConn' },
            native: { preset: 'PluginPreset' },
            shared: { connection: 'SharedConn', preset: 'SharedPreset' },
        })).toEqual({
            connection: { scope: 'target', value: 'OwnConn' },
            preset: { scope: 'plugin', value: 'PluginPreset' },
        });
    });

    test('resolveAiRow supports scope: builtin and preserves CURRENT_PRESET_SENTINEL', () => {
        expect(resolveAiRow({
            own: {},
            native: {},
            shared: {},
            fallbackConnection: { scope: 'current' },
            fallbackPreset: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        })).toEqual({
            connection: { scope: 'current', value: '' },
            preset: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        });

        expect(resolveAiRow({
            own: {},
            native: {},
            shared: { preset: CURRENT_PRESET_SENTINEL },
            fallbackPreset: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        }).preset).toEqual({ scope: 'shared', value: CURRENT_PRESET_SENTINEL });

        expect(resolveAiRow({
            own: { preset: CURRENT_PRESET_SENTINEL },
            native: { preset: 'NativePreset' },
            shared: { preset: 'SharedPreset' },
            fallbackPreset: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        }).preset).toEqual({ scope: 'target', value: CURRENT_PRESET_SENTINEL });

        expect(resolveAiRow({
            own: { preset: BUILTIN_PRESET_REFS.pluginOnly },
            shared: { preset: CURRENT_PRESET_SENTINEL },
            fallbackPreset: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        }).preset).toEqual({ scope: 'target', value: BUILTIN_PRESET_REFS.pluginOnly });
    });

    test('aiTarget defaults unconditionally to built-in plugin-only and maps CURRENT_PRESET_SENTINEL to empty string', () => {
        globalThis.Luker = {
            getContext: () => ({
                presets: { list: () => [] },
                getPresetManager: () => ({ getAllPresets: () => [] }),
            }),
        };

        expect(aiTarget('ask', { ai: {} })).toEqual({
            apiPresetName: '',
            llmPresetName: BUILTIN_PRESET_REFS.pluginOnly,
        });

        expect(aiTarget('ask', {
            ai: { default: { preset: CURRENT_PRESET_SENTINEL } },
        })).toEqual({
            apiPresetName: '',
            llmPresetName: '',
        });

        expect(aiTarget('ask', {
            ai: {
                default: { preset: CURRENT_PRESET_SENTINEL },
                ask: { preset: BUILTIN_PRESET_REFS.pluginOnly },
            },
        })).toEqual({
            apiPresetName: '',
            llmPresetName: BUILTIN_PRESET_REFS.pluginOnly,
        });

        // Disk user preset named "plugin-only" does not shadow empty built-in default,
        // while explicit literal "plugin-only" still resolves verbatim.
        globalThis.Luker = {
            getContext: () => ({
                presets: { list: () => [{ collection: 'openai', name: 'plugin-only' }] },
                getPresetManager: () => ({ getAllPresets: () => ['plugin-only'] }),
            }),
        };
        expect(aiTarget('ask', { ai: {} }).llmPresetName).toBe(BUILTIN_PRESET_REFS.pluginOnly);
        expect(aiTarget('ask', { ai: { default: { preset: 'plugin-only' } } }).llmPresetName).toBe('plugin-only');
    });
});
