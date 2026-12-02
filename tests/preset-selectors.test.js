// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
} from '../public/scripts/lib/builtin-presets.js';
import {
    buildPluginPresetSelectOptions,
    renderPluginOpenAIPresetOptions,
    formatPluginPresetDisplayName,
} from '../public/scripts/lens-shared/preset-selectors.js';

describe('preset-selectors plugin built-in helpers', () => {
    test('buildPluginPresetSelectOptions in root mode puts built-in default then follow-main then user presets', () => {
        const opts = buildPluginPresetSelectOptions(['Custom A', 'plugin-only', 'Custom B'], {
            mode: 'root',
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
            selectedName: '',
        });

        expect(opts).toEqual([
            { value: '', label: 'Default (Built-in plugin-only)' },
            { value: CURRENT_PRESET_SENTINEL, label: 'Follow active main preset' },
            { value: 'Custom A', label: 'Custom A' },
            { value: 'plugin-only', label: 'plugin-only' },
            { value: 'Custom B', label: 'Custom B' },
        ]);
    });

    test('buildPluginPresetSelectOptions supports agent-director root default', () => {
        const opts = buildPluginPresetSelectOptions(['Custom'], {
            mode: 'root',
            defaultBuiltin: BUILTIN_PRESET_IDS.agentDirector,
        });

        expect(opts[0]).toEqual({ value: '', label: 'Default (Built-in agent-director)' });
        expect(opts[1]).toEqual({ value: CURRENT_PRESET_SENTINEL, label: 'Follow active main preset' });
    });

    test('buildPluginPresetSelectOptions never emits (missing) for empty, sentinel, or valid builtin refs', () => {
        for (const selectedName of [
            '',
            CURRENT_PRESET_SENTINEL,
            BUILTIN_PRESET_REFS.pluginOnly,
            BUILTIN_PRESET_REFS.agentDirector,
        ]) {
            const opts = buildPluginPresetSelectOptions([], {
                mode: 'root',
                selectedName,
            });
            expect(opts.some(o => o.label.includes('(missing)'))).toBe(false);
            expect(opts.some(o => o.value === selectedName)).toBe(true);
        }
    });

    test('buildPluginPresetSelectOptions emits (missing) only for absent user names or unknown builtin syntax', () => {
        const missingUser = buildPluginPresetSelectOptions(['Existing'], {
            mode: 'root',
            selectedName: 'DeletedPreset',
        });
        expect(missingUser.at(-1)).toEqual({
            value: 'DeletedPreset',
            label: 'DeletedPreset (missing)',
        });

        const unknownBuiltin = buildPluginPresetSelectOptions(['Existing'], {
            mode: 'root',
            selectedName: 'luker:builtin:unknown',
        });
        expect(unknownBuiltin.at(-1)).toEqual({
            value: 'luker:builtin:unknown',
            label: 'luker:builtin:unknown (missing)',
        });
    });

    test('buildPluginPresetSelectOptions in inherit mode puts inheritLabel, explicit builtin overrides, sentinel, then user presets', () => {
        const opts = buildPluginPresetSelectOptions(['Alpha', 'Beta'], {
            mode: 'inherit',
            inheritLabel: 'Follow orchestration default',
            includeBuiltinOverrides: ['plugin-only', 'agent-director'],
            selectedName: BUILTIN_PRESET_REFS.agentDirector,
        });

        expect(opts).toEqual([
            { value: '', label: 'Follow orchestration default' },
            { value: BUILTIN_PRESET_REFS.pluginOnly, label: 'Built-in · plugin-only' },
            { value: BUILTIN_PRESET_REFS.agentDirector, label: 'Built-in · agent-director' },
            { value: CURRENT_PRESET_SENTINEL, label: 'Follow active main preset' },
            { value: 'Alpha', label: 'Alpha' },
            { value: 'Beta', label: 'Beta' },
        ]);
    });

    test('renderPluginOpenAIPresetOptions escapes HTML, sorts when requested, and marks selected option', () => {
        const context = {
            getPresetManager: () => ({
                getAllPresets: () => ['Zebra & Co', '<script>', 'Alpha'],
            }),
        };

        const html = renderPluginOpenAIPresetOptions(context, CURRENT_PRESET_SENTINEL, {
            mode: 'root',
            sort: true,
        });

        expect(html).toContain('<option value="">Default (Built-in plugin-only)</option>');
        expect(html).toContain(`<option value="${CURRENT_PRESET_SENTINEL}" selected>Follow active main preset</option>`);
        expect(html).toContain('<option value="&lt;script&gt;">&lt;script&gt;</option>');
        expect(html).toContain('<option value="Zebra &amp; Co">Zebra &amp; Co</option>');
        expect(html.indexOf('Alpha')).toBeLessThan(html.indexOf('Zebra &amp; Co'));
    });

    test('formatPluginPresetDisplayName resolves default, sentinel, builtin refs, user presets, and missing user names', () => {
        expect(formatPluginPresetDisplayName('')).toEqual({
            text: 'Default (Built-in plugin-only)',
            missing: false,
            kind: 'default-builtin',
        });

        expect(formatPluginPresetDisplayName('', { defaultBuiltin: 'agent-director' })).toEqual({
            text: 'Default (Built-in agent-director)',
            missing: false,
            kind: 'default-builtin',
        });

        expect(formatPluginPresetDisplayName('', { inheritLabel: 'Follow orchestration default' })).toEqual({
            text: 'Follow orchestration default',
            missing: false,
            kind: 'default-builtin',
        });

        expect(formatPluginPresetDisplayName(CURRENT_PRESET_SENTINEL, { userNames: [] })).toEqual({
            text: 'Follow active main preset',
            missing: false,
            kind: 'current',
        });

        expect(formatPluginPresetDisplayName(BUILTIN_PRESET_REFS.pluginOnly, { userNames: [] })).toEqual({
            text: 'Built-in · plugin-only',
            missing: false,
            kind: 'builtin',
        });

        expect(formatPluginPresetDisplayName(BUILTIN_PRESET_REFS.agentDirector, { userNames: [] })).toEqual({
            text: 'Built-in · agent-director',
            missing: false,
            kind: 'builtin',
        });

        expect(formatPluginPresetDisplayName('MyCustom', { userNames: ['MyCustom'] })).toEqual({
            text: 'MyCustom',
            missing: false,
            kind: 'user',
        });

        expect(formatPluginPresetDisplayName('MyCustom', { userNames: null })).toEqual({
            text: 'MyCustom',
            missing: false,
            kind: 'user',
        });

        expect(formatPluginPresetDisplayName('MissingUser', { userNames: ['MyCustom'] })).toEqual({
            text: 'MissingUser (missing)',
            missing: true,
            kind: 'missing',
        });

        expect(formatPluginPresetDisplayName('luker:builtin:unknown', { userNames: null })).toEqual({
            text: 'luker:builtin:unknown (missing)',
            missing: true,
            kind: 'missing',
        });
    });

    test('formatPluginPresetDisplayName and buildPluginPresetSelectOptions apply custom translate callback', () => {
        const dict = {
            'Default (Built-in plugin-only)': '默认（内置 plugin-only）',
            'Follow active main preset': '跟随当前主预设',
            '(missing)': '（缺失）',
        };
        const translate = (k) => dict[k] ?? k;

        const opts = buildPluginPresetSelectOptions([], {
            selectedName: 'Gone',
            translate,
        });
        expect(opts).toEqual([
            { value: '', label: '默认（内置 plugin-only）' },
            { value: CURRENT_PRESET_SENTINEL, label: '跟随当前主预设' },
            { value: 'Gone', label: 'Gone （缺失）' },
        ]);

        expect(formatPluginPresetDisplayName('', { translate }).text).toBe('默认（内置 plugin-only）');
        expect(formatPluginPresetDisplayName(CURRENT_PRESET_SENTINEL, { translate }).text).toBe('跟随当前主预设');
    });
});
