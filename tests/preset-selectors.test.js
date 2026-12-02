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
    getPresetGroups,
    getOpenAIPresetGroups,
    buildGroupedPresetModel,
    buildPluginGroupedPresetModel,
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

describe('preset-selectors grouped model helpers', () => {
    test('getPresetGroups prefers context.presets.getGroups, falls back to PresetManager, and clones safely', () => {
        const raw = [{ id: 'g1', name: 'RP', parentId: null, presets: ['Alpha'] }];
        const ctxWithApi = {
            presets: { getGroups: (api) => (api === 'openai' ? raw : []) },
        };
        const out = getOpenAIPresetGroups(ctxWithApi);
        expect(out).toEqual([{ id: 'g1', name: 'RP', parentId: null, presets: ['Alpha'] }]);
        out[0].presets.push('Mutated');
        expect(raw[0].presets).toEqual(['Alpha']);

        const ctxWithManagerOnly = {
            getPresetManager: (api) => (api === 'kobold'
                ? { getPresetGroups: () => [{ id: 'k1', name: 'Kobold', presets: ['K1'] }] }
                : null),
        };
        expect(getPresetGroups(ctxWithManagerOnly, 'kobold')).toEqual([
            { id: 'k1', name: 'Kobold', parentId: null, presets: ['K1'] },
        ]);
        expect(getPresetGroups(null, 'openai')).toEqual([]);
    });

    test('buildGroupedPresetModel nests groups, computes recursive totalCount, prunes empty branches, and builds ancestor map', () => {
        const model = buildGroupedPresetModel({
            pinned: [{ value: '', label: 'Default' }],
            userItems: ['Loose', 'DeepPreset', 'MidPreset', 'OrphanItem'],
            groups: [
                { id: 'root', name: 'Fiction', parentId: null, presets: [] },
                { id: 'mid', name: 'Fantasy', parentId: 'root', presets: ['MidPreset'] },
                { id: 'leaf', name: 'Dark Fantasy', parentId: 'mid', presets: ['DeepPreset'] },
                { id: 'empty-root', name: 'Empty Root', parentId: null, presets: ['NotInList'] },
                { id: 'empty-child', name: 'Empty Child', parentId: 'empty-root', presets: [] },
                { id: 'orphan', name: 'Orphan Folder', parentId: 'deleted-parent', presets: ['OrphanItem'] },
            ],
        });

        expect(model.pinned).toEqual([{ value: '', label: 'Default' }]);
        expect(model.ungrouped).toEqual([{ value: 'Loose', label: 'Loose' }]);
        expect(model.groups).toEqual([
            {
                id: 'root',
                name: 'Fiction',
                depth: 0,
                totalCount: 2,
                items: [],
                children: [
                    {
                        id: 'mid',
                        name: 'Fantasy',
                        depth: 1,
                        totalCount: 2,
                        items: [{ value: 'MidPreset', label: 'MidPreset' }],
                        children: [
                            {
                                id: 'leaf',
                                name: 'Dark Fantasy',
                                depth: 2,
                                totalCount: 1,
                                items: [{ value: 'DeepPreset', label: 'DeepPreset' }],
                                children: [],
                            },
                        ],
                    },
                ],
            },
            {
                id: 'orphan',
                name: 'Orphan Folder',
                depth: 0,
                totalCount: 1,
                items: [{ value: 'OrphanItem', label: 'OrphanItem' }],
                children: [],
            },
        ]);

        expect(model.ancestorGroupIdsByValue.get('DeepPreset')).toEqual(['root', 'mid', 'leaf']);
        expect(model.ancestorGroupIdsByValue.get('MidPreset')).toEqual(['root', 'mid']);
        expect(model.ancestorGroupIdsByValue.get('OrphanItem')).toEqual(['orphan']);
        expect(model.ancestorGroupIdsByValue.has('Loose')).toBe(false);
        expect(model.flatOptions.map(o => o.value)).toEqual(['', 'Loose', 'MidPreset', 'DeepPreset', 'OrphanItem']);
    });

    test('buildGroupedPresetModel rescues cyclic parentId groups without infinite recursion or preset loss', () => {
        const model = buildGroupedPresetModel({
            userItems: ['A1', 'B1'],
            groups: [
                { id: 'a', name: 'Cycle A', parentId: 'b', presets: ['A1'] },
                { id: 'b', name: 'Cycle B', parentId: 'a', presets: ['B1'] },
            ],
        });

        expect(model.flatOptions.map(o => o.value)).toEqual(['A1', 'B1']);
        expect(model.groups).toHaveLength(1);
        expect(model.groups[0].id).toBe('a');
        expect(model.groups[0].depth).toBe(0);
        expect(model.groups[0].totalCount).toBe(2);
        expect(model.groups[0].children).toHaveLength(1);
        expect(model.groups[0].children[0].id).toBe('b');
        expect(model.groups[0].children[0].depth).toBe(1);
        expect(model.ancestorGroupIdsByValue.get('B1')).toEqual(['a', 'b']);
    });

    test('buildGroupedPresetModel preserves missing selectedValue outside groups when enabled', () => {
        const preserved = buildGroupedPresetModel({
            pinned: [{ value: '', label: 'Default' }],
            userItems: ['Alpha'],
            groups: [{ id: 'g1', name: 'Folder', parentId: null, presets: ['Alpha'] }],
            selectedValue: 'DeletedOne',
            preserveMissing: true,
        });
        expect(preserved.ungrouped).toEqual([
            { value: 'DeletedOne', label: 'DeletedOne (missing)', missing: true },
        ]);
        expect(preserved.ancestorGroupIdsByValue.has('DeletedOne')).toBe(false);

        const omitted = buildGroupedPresetModel({
            pinned: [{ value: '', label: 'Default' }],
            userItems: ['Alpha'],
            groups: [{ id: 'g1', name: 'Folder', parentId: null, presets: ['Alpha'] }],
            selectedValue: 'DeletedOne',
            preserveMissing: false,
        });
        expect(omitted.ungrouped).toEqual([]);
    });

    test('buildGroupedPresetModel supports multi-API groupsByApi with namespaced IDs and root disambiguation', () => {
        const singleApiModel = buildGroupedPresetModel({
            userItems: [
                { value: 'Story', label: 'Story (openai)', matchName: 'Story', api: 'openai' },
                { value: 'Loose', label: 'Loose (kobold)', matchName: 'Loose', api: 'kobold' },
            ],
            groupsByApi: {
                openai: [{ id: 'g1', name: 'RP', parentId: null, presets: ['Story'] }],
                kobold: [{ id: 'g1', name: 'Empty', parentId: null, presets: ['Other'] }],
            },
        });
        // Only one API has non-empty groups -> no API suffix on root label
        expect(singleApiModel.groups).toHaveLength(1);
        expect(singleApiModel.groups[0].id).toBe('openai:g1');
        expect(singleApiModel.groups[0].name).toBe('RP');
        expect(singleApiModel.ungrouped).toEqual([
            { value: 'Loose', label: 'Loose (kobold)', matchName: 'Loose', api: 'kobold' },
        ]);

        const multiApiModel = buildGroupedPresetModel({
            userItems: [
                { value: 'Story', label: 'Story (openai)', matchName: 'Story', api: 'openai' },
                { value: 'Classic', label: 'Classic (kobold)', matchName: 'Classic', api: 'kobold' },
            ],
            groupsByApi: {
                openai: [{ id: 'g1', name: 'RP', parentId: null, presets: ['Story'] }],
                kobold: [{ id: 'g1', name: 'RP', parentId: null, presets: ['Classic'] }],
            },
        });
        // Multiple APIs have non-empty groups -> root labels disambiguated with (api)
        expect(multiApiModel.groups.map(g => ({ id: g.id, name: g.name }))).toEqual([
            { id: 'openai:g1', name: 'RP (openai)' },
            { id: 'kobold:g1', name: 'RP (kobold)' },
        ]);
        expect(multiApiModel.ancestorGroupIdsByValue.get('Story')).toEqual(['openai:g1']);
        expect(multiApiModel.ancestorGroupIdsByValue.get('Classic')).toEqual(['kobold:g1']);
    });

    test('buildPluginGroupedPresetModel composes plugin pinned options with live OpenAI preset groups', () => {
        const context = {
            presets: {
                getGroups: () => [
                    { id: 'g1', name: 'Work', parentId: null, presets: ['Structured'] },
                ],
            },
        };
        const model = buildPluginGroupedPresetModel(context, ['Structured', 'Casual'], {
            mode: 'inherit',
            inheritLabel: 'Follow orchestration default',
            includeBuiltinOverrides: ['plugin-only', 'agent-director'],
            selectedName: 'GhostPreset',
        });

        expect(model.pinned).toEqual([
            { value: '', label: 'Follow orchestration default' },
            { value: BUILTIN_PRESET_REFS.pluginOnly, label: 'Built-in · plugin-only' },
            { value: BUILTIN_PRESET_REFS.agentDirector, label: 'Built-in · agent-director' },
            { value: CURRENT_PRESET_SENTINEL, label: 'Follow active main preset' },
        ]);
        expect(model.ungrouped).toEqual([
            { value: 'Casual', label: 'Casual' },
            { value: 'GhostPreset', label: 'GhostPreset (missing)', missing: true },
        ]);
        expect(model.groups).toEqual([
            {
                id: 'g1',
                name: 'Work',
                depth: 0,
                totalCount: 1,
                items: [{ value: 'Structured', label: 'Structured' }],
                children: [],
            },
        ]);
    });
});
