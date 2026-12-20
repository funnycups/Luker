import { describe, test, expect } from '@jest/globals';

describe('scope-picker: listAllOrchPresetScopes', () => {
    test('returns empty array when orchestrator extension API and scope provider are absent and ignores private extensionSettings', async () => {
        const { listAllOrchPresetScopes, unregisterSkillScopeProvider } = await import('../../public/scripts/skills/scope-picker.js');
        unregisterSkillScopeProvider('orch-preset');
        const context = {
            extensionSettings: {
                orchestrator: {
                    presetLibraries: {
                        spec: { s1: { name: 'PrivateLeak' } },
                    },
                },
            },
            getExtensionApi: () => null,
        };
        expect(listAllOrchPresetScopes(context)).toEqual([]);
    });

    test('enumerates presets via context.getExtensionApi("orchestrator").listPresetScopes sorted by mode and name', async () => {
        const { listAllOrchPresetScopes, unregisterSkillScopeProvider } = await import('../../public/scripts/skills/scope-picker.js');
        unregisterSkillScopeProvider('orch-preset');
        const context = {
            getExtensionApi: (name) => (name === 'orchestrator'
                ? {
                    listPresetScopes: () => [
                        { mode: 'spec', name: 'Spec Default' },
                        { mode: 'agenda', name: 'Agenda B' },
                        { mode: 'agenda', name: 'Agenda A' },
                        { mode: 'director', name: 'Director X' },
                        { mode: 'spec', name: '   ' },
                    ],
                }
                : null),
        };
        const result = listAllOrchPresetScopes(context);
        expect(result).toEqual([
            { mode: 'agenda', name: 'Agenda A' },
            { mode: 'agenda', name: 'Agenda B' },
            { mode: 'director', name: 'Director X' },
            { mode: 'spec', name: 'Spec Default' },
        ]);
    });

    test('supports generic registerSkillScopeProvider("orch-preset") hook and skips entries without a name', async () => {
        const {
            listAllOrchPresetScopes,
            registerSkillScopeProvider,
        } = await import('../../public/scripts/skills/scope-picker.js');
        const off = registerSkillScopeProvider('orch-preset', () => [
            { mode: 'spec', name: 'Good' },
            { mode: 'spec', name: '' },
            { mode: 'agenda' },
        ]);
        try {
            expect(listAllOrchPresetScopes({})).toEqual([
                { mode: 'spec', name: 'Good' },
            ]);
        } finally {
            off();
        }
    });
});

describe('scope-picker: buildScopePickerHtml with orch-preset kind', () => {
    test('renders orch-preset radio and dropdown when orchPresetScopes is non-empty', async () => {
        const { buildScopePickerHtml } = await import('../../public/scripts/skills/scope-picker.js');
        const html = buildScopePickerHtml({
            title: 'Pick scope',
            t: (s) => s,
            suggestKind: 'orch-preset',
            suggestPreset: '',
            suggestChar: '',
            suggestOrchPreset: { mode: 'director', name: 'RP4' },
            presets: [],
            characters: [],
            orchPresetScopes: [
                { mode: 'director', name: 'RP4' },
                { mode: 'agenda', name: 'Casual' },
            ],
        });
        // Radio present and checked when suggestKind matches
        expect(html).toMatch(/<input type="radio"[^>]*value="orch-preset"[^>]*checked/);
        // Both options rendered with canonical scope-encoded values
        expect(html).toContain('value="orch-preset/director/RP4"');
        expect(html).toContain('value="orch-preset/agenda/Casual"');
        // Suggested tuple is selected
        expect(html).toMatch(/value="orch-preset\/director\/RP4"[^>]*selected/);
        // Sub-row is not hidden when suggestKind === 'orch-preset'
        expect(html).toMatch(/data-skill-scope-row="orch-preset"(?![^>]*hidden)/);
        // Preset and character rows ARE hidden — order-agnostic on `hidden`
        // vs `data-skill-scope-row` because they can appear in either order
        // within the opening tag; assert both attributes exist on the same
        // <div> without pinning byte-order.
        expect(html).toMatch(/<div\b[^>]*\bdata-skill-scope-row="preset"[^>]*\bhidden\b|<div\b[^>]*\bhidden\b[^>]*\bdata-skill-scope-row="preset"/);
        expect(html).toMatch(/<div\b[^>]*\bdata-skill-scope-row="character"[^>]*\bhidden\b|<div\b[^>]*\bhidden\b[^>]*\bdata-skill-scope-row="character"/);
    });

    test('renders empty-state placeholder when orchPresetScopes is empty', async () => {
        const { buildScopePickerHtml } = await import('../../public/scripts/skills/scope-picker.js');
        const html = buildScopePickerHtml({
            title: 'Pick scope',
            t: (s) => s,
            suggestKind: 'global',
            suggestPreset: '',
            suggestChar: '',
            suggestOrchPreset: null,
            presets: [],
            characters: [],
            orchPresetScopes: [],
        });
        // Radio still renders (letting users see the kind exists) but the
        // dropdown falls back to a disabled placeholder — mirrors how preset
        // and character rows handle empty lists.
        expect(html).toMatch(/<input type="radio"[^>]*value="orch-preset"/);
        expect(html).toContain('(no orchestrator presets)');
    });
});
