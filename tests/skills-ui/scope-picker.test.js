// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';

describe('scope-picker — pure helpers', () => {
    let mod;
    beforeEach(async () => {
        mod = await import('../../public/scripts/skills/scope-picker.js');
    });

    test('listAllPresets walks every known preset manager, dedupes by name, and sorts', () => {
        const managers = {
            openai: { getAllPresets: () => ['zulu', 'fast', 'slow'] },
            claude: { getAllPresets: () => ['slow', 'alpha'] },
        };
        const out = mod.listAllPresets({ getPresetManager: (api) => managers[api] || null });
        expect(out.map(p => p.name)).toEqual(['alpha', 'fast', 'slow', 'zulu']);
        expect(out.find(p => p.name === 'slow')).toEqual({ name: 'slow', api: 'openai' });
        expect(mod.listAllPresets({})).toEqual([]);
        expect(mod.listAllPresets(null)).toEqual([]);
        expect(mod.listAllPresets({ getPresetManager: () => null })).toEqual([]);
    });

    test('getActivePresetName returns the first manager-reported selected preset', () => {
        const ctx = {
            getPresetManager: (api) => {
                if (api === 'openai') return { getSelectedPresetName: () => '' };
                if (api === 'claude') return { getSelectedPresetName: () => 'thoughtful' };
                return null;
            },
        };
        expect(mod.getActivePresetName(ctx)).toBe('thoughtful');
        expect(mod.getActivePresetName({})).toBe('');
        expect(mod.getActivePresetName({ getPresetManager: () => null })).toBe('');
    });

    test('listCharacters returns avatar-as-value, name-as-label pairs sorted by label', () => {
        const ctx = {
            characters: [
                { name: 'Bob', avatar: 'bob.png' },
                { name: 'Alice', avatar: 'alice.png' },
                { name: '', avatar: 'orphan.png' },
                { avatar: '' },
                null,
            ],
        };
        expect(mod.listCharacters(ctx)).toEqual([
            { value: 'alice.png', label: 'Alice (alice.png)' },
            { value: 'bob.png', label: 'Bob (bob.png)' },
            { value: 'orphan.png', label: 'orphan.png' },
        ]);
    });

    test('listAllOrchPresetScopes uses extension API or registered provider and ignores private extensionSettings', () => {
        mod.unregisterSkillScopeProvider('orch-preset');
        expect(mod.listAllOrchPresetScopes({
            extensionSettings: { orchestrator: { presetLibraries: { spec: { s1: { name: 'PrivateLeak' } } } } },
            getExtensionApi: () => null,
        })).toEqual([]);

        const viaApi = mod.listAllOrchPresetScopes({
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
        });
        expect(viaApi).toEqual([
            { mode: 'agenda', name: 'Agenda A' },
            { mode: 'agenda', name: 'Agenda B' },
            { mode: 'director', name: 'Director X' },
            { mode: 'spec', name: 'Spec Default' },
        ]);

        const off = mod.registerSkillScopeProvider('orch-preset', () => [
            { mode: 'spec', name: 'Good' },
            { mode: 'spec', name: '' },
            { mode: 'agenda' },
        ]);
        try {
            expect(mod.listAllOrchPresetScopes({})).toEqual([{ mode: 'spec', name: 'Good' }]);
        } finally {
            off();
        }
    });

    test('buildScopePickerHtml renders preset, character, global, and orch-preset rows without connection-profile field', () => {
        const presetHtml = mod.buildScopePickerHtml({
            title: 'Move "demo" to scope',
            t: (s) => s,
            suggestKind: 'preset',
            suggestPreset: 'fast',
            suggestChar: '',
            presets: [{ name: 'fast', api: 'openai' }, { name: 'slow', api: 'openai' }],
            characters: [{ value: 'a.png', label: 'A' }],
        });
        expect(presetHtml).toMatch(/value="preset"\s+checked/);
        expect(presetHtml).toMatch(/<option value="fast" selected>/);
        expect(presetHtml).toMatch(/luker_skill_scope_character_fields"\s+hidden/);
        expect(presetHtml).toMatch(/luker_skill_scope_preset_fields"\s+data-skill-scope-row="preset"/);
        expect(presetHtml).not.toContain('data-skill-scope-api');
        expect(presetHtml).not.toContain('Connection profile');

        const globalHtml = mod.buildScopePickerHtml({
            title: 'Scope',
            t: (s) => s,
            suggestKind: 'global',
            suggestPreset: '',
            suggestChar: '',
            presets: [],
            characters: [],
        });
        expect(globalHtml).toMatch(/luker_skill_scope_preset_fields"\s+hidden/);
        expect(globalHtml).toMatch(/luker_skill_scope_character_fields"\s+hidden/);

        const emptyPresetHtml = mod.buildScopePickerHtml({
            title: 'Scope',
            t: (s) => s,
            suggestKind: 'preset',
            suggestPreset: '',
            suggestChar: '',
            presets: [],
            characters: [],
        });
        expect(emptyPresetHtml).toContain('(no chat completion presets)');

        const orchHtml = mod.buildScopePickerHtml({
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
        expect(orchHtml).toMatch(/<input type="radio"[^>]*value="orch-preset"[^>]*checked/);
        expect(orchHtml).toContain('value="orch-preset/director/RP4"');
        expect(orchHtml).toContain('value="orch-preset/agenda/Casual"');
        expect(orchHtml).toMatch(/value="orch-preset\/director\/RP4"[^>]*selected/);
        expect(orchHtml).toMatch(/data-skill-scope-row="orch-preset"(?![^>]*hidden)/);
        expect(orchHtml).toMatch(/<div\b[^>]*\bdata-skill-scope-row="preset"[^>]*\bhidden\b|<div\b[^>]*\bhidden\b[^>]*\bdata-skill-scope-row="preset"/);
        expect(orchHtml).toMatch(/<div\b[^>]*\bdata-skill-scope-row="character"[^>]*\bhidden\b|<div\b[^>]*\bhidden\b[^>]*\bdata-skill-scope-row="character"/);

        const emptyOrchHtml = mod.buildScopePickerHtml({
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
        expect(emptyOrchHtml).toMatch(/<input type="radio"[^>]*value="orch-preset"/);
        expect(emptyOrchHtml).toContain('(no orchestrator presets)');
    });
});

describe('pickTargetScope — validation & slash-in-name handling', () => {
    let origToastr;
    beforeEach(() => {
        origToastr = global.toastr;
        global.toastr = { info: jest.fn(), success: jest.fn(), error: jest.fn() };
    });
    afterEach(() => { global.toastr = origToastr; });

    function makeDialogContext({ radioKind, selectValues = {}, result = 1, extra = {} }) {
        let popupInstance;
        const dlg = {
            querySelector(sel) {
                if (sel.includes(':checked')) return { value: radioKind };
                for (const [key, val] of Object.entries(selectValues)) {
                    if (sel.includes(key)) return { value: val };
                }
                return null;
            },
            querySelectorAll: () => [],
        };
        const Popup = class {
            constructor(_html, _type, _val, opts) {
                this.opts = opts || {};
                this.dlg = dlg;
                popupInstance = this;
            }
            async show() {
                return result;
            }
        };
        return {
            ctx: {
                characters: [],
                getPresetManager: () => null,
                Popup,
                POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null },
                POPUP_TYPE: { CONFIRM: 2, INPUT: 3 },
                ...extra,
            },
            getPopup: () => popupInstance,
        };
    }

    test('rejects empty preset selection and preserves slashes in orch-preset names', async () => {
        const { pickTargetScope } = await import('../../public/scripts/skills/scope-picker.js');

        const bad = makeDialogContext({ radioKind: 'preset', selectValues: { 'data-skill-scope-preset': '' } });
        const pBad = pickTargetScope(bad.ctx, (s) => s, 'Move x', { kind: 'preset', name: '' });
        expect(bad.getPopup().opts.onClosing({ result: 1, dlg: bad.getPopup().dlg })).toBe(false);
        expect(global.toastr.error).toHaveBeenCalled();
        await pBad;

        const orch = makeDialogContext({
            radioKind: 'orch-preset',
            selectValues: { 'data-skill-scope-orch-preset': 'orch-preset/director/Story/Arc 1/Draft' },
            extra: {
                getExtensionApi: (name) => (name === 'orchestrator'
                    ? { listPresetScopes: () => [{ mode: 'director', name: 'Story/Arc 1/Draft' }] }
                    : null),
            },
        });
        const pOrch = pickTargetScope(orch.ctx, (s) => s, 'Move x', {
            kind: 'orch-preset',
            mode: 'director',
            name: 'Story/Arc 1/Draft',
        });
        expect(orch.getPopup().opts.onClosing({ result: 1, dlg: orch.getPopup().dlg })).toBe(true);
        await expect(pOrch).resolves.toEqual({
            kind: 'orch-preset',
            mode: 'director',
            name: 'Story/Arc 1/Draft',
        });
    });
});
