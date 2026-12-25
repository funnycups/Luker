/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, jest, test } from '@jest/globals';

import {
    createCharacterExportDialogContent,
    openCharacterExportDialog,
} from '../../public/scripts/character/export-dialog.js';

describe('character export dialog', () => {
    test('defaults to PNG + V3, hides v3-compat for JSON, and restores it for PNG', () => {
        const { element, readSelection } = createCharacterExportDialogContent({
            characterName: 'Seraphina',
            skills: [],
            tr: (key) => key,
        });

        const formatSelect = element.querySelector('#character_export_format');
        const specSelect = element.querySelector('#character_export_spec');
        const hintEl = element.querySelector('#character_export_spec_hint');

        expect(readSelection()).toEqual({ format: 'png', cardSpec: 'v3', includeSkills: false });
        expect([...specSelect.options].map(option => option.value)).toEqual(['v3', 'v3-compat', 'v2']);
        expect(element.querySelector('#character_export_include_skills')).toBeNull();
        expect(hintEl.textContent).toContain('ccv3');

        // Select v3-compat under PNG
        specSelect.value = 'v3-compat';
        specSelect.dispatchEvent(new Event('change'));
        expect(readSelection()).toEqual({ format: 'png', cardSpec: 'v3-compat', includeSkills: false });
        expect(hintEl.textContent).toContain('chara');

        // Switch format to JSON -> removes v3-compat and falls back cleanly to v3
        formatSelect.value = 'json';
        formatSelect.dispatchEvent(new Event('change'));
        expect([...specSelect.options].map(option => option.value)).toEqual(['v3', 'v2']);
        expect(specSelect.value).toBe('v3');
        expect(readSelection()).toEqual({ format: 'json', cardSpec: 'v3', includeSkills: false });

        // Select V2 under JSON
        specSelect.value = 'v2';
        specSelect.dispatchEvent(new Event('change'));
        expect(readSelection()).toEqual({ format: 'json', cardSpec: 'v2', includeSkills: false });
        expect(hintEl.textContent).toContain('CCv2');

        // Switch back to PNG -> restores v3-compat between v3 and v2 while keeping v2 selected
        formatSelect.value = 'png';
        formatSelect.dispatchEvent(new Event('change'));
        expect([...specSelect.options].map(option => option.value)).toEqual(['v3', 'v3-compat', 'v2']);
        expect(specSelect.value).toBe('v2');
        expect(readSelection()).toEqual({ format: 'png', cardSpec: 'v2', includeSkills: false });
    });

    test('renders character-scope skills checkbox checked by default when skills are installed', () => {
        const { element, readSelection } = createCharacterExportDialogContent({
            characterName: 'Alice',
            skills: [{ name: 'lantern-lore' }, { name: 'combat-sheet' }],
            tr: (key) => key,
        });

        const checkbox = element.querySelector('#character_export_include_skills');
        const listItems = [...element.querySelectorAll('.luker_skill_export_confirm_list li')].map(li => li.textContent);
        const scopeText = element.querySelector('.luker_skill_export_confirm_scope')?.textContent;

        expect(checkbox.checked).toBe(true);
        expect(listItems).toEqual(['lantern-lore', 'combat-sheet']);
        expect(scopeText).toBe('Character: Alice');
        expect(readSelection()).toEqual({ format: 'png', cardSpec: 'v3', includeSkills: true });

        checkbox.checked = false;
        expect(readSelection()).toEqual({ format: 'png', cardSpec: 'v3', includeSkills: false });
    });

    test('openCharacterExportDialog returns null on cancel and returns chosen options on confirm', async () => {
        class FakePopup {
            constructor(content, type, inputValue, options) {
                this.content = content;
                this.type = type;
                this.options = options;
            }
            async show() {
                if (this.options.onBeforeResolve) {
                    this.options.onBeforeResolve(this.content);
                }
                return FakePopup.nextResult;
            }
        }
        FakePopup.nextResult = null;

        const cancelled = await openCharacterExportDialog({
            context: { characters: [{ avatar: 'alice.png', name: 'Alice' }] },
            characterFile: 'alice.png',
            Popup: FakePopup,
            POPUP_TYPE: { CONFIRM: 2 },
            POPUP_RESULT: { AFFIRMATIVE: 1 },
            tr: (key) => key,
            listSkills: jest.fn(async () => [{ name: 'alpha' }]),
        });
        expect(cancelled).toBeNull();

        class SelectingPopup {
            constructor(content) {
                this.content = content;
            }
            async show() {
                const formatSelect = this.content.querySelector('#character_export_format');
                const specSelect = this.content.querySelector('#character_export_spec');
                const checkbox = this.content.querySelector('#character_export_include_skills');
                formatSelect.value = 'png';
                formatSelect.dispatchEvent(new Event('change'));
                specSelect.value = 'v2';
                specSelect.dispatchEvent(new Event('change'));
                checkbox.checked = false;
                return 1;
            }
        }

        const confirmed = await openCharacterExportDialog({
            context: { characters: [{ avatar: 'alice.png', name: 'Alice' }] },
            characterFile: 'alice.png',
            Popup: SelectingPopup,
            POPUP_TYPE: { CONFIRM: 2 },
            POPUP_RESULT: { AFFIRMATIVE: 1 },
            tr: (key) => key,
            listSkills: jest.fn(async () => [{ name: 'alpha' }]),
        });
        expect(confirmed).toEqual({ format: 'png', cardSpec: 'v2', includeSkills: false });
    });

    test('openCharacterExportDialog surfaces skill listing errors via toast while still allowing export', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const toast = { error: jest.fn() };
        class ConfirmPopup {
            async show() {
                return 1;
            }
        }
        try {
            const result = await openCharacterExportDialog({
                context: {},
                characterFile: 'alice.png',
                characterName: 'Alice',
                Popup: ConfirmPopup,
                POPUP_TYPE: { CONFIRM: 2 },
                POPUP_RESULT: { AFFIRMATIVE: 1 },
                tr: (key) => key,
                listSkills: jest.fn(async () => { throw new Error('skills unavailable'); }),
                toast,
            });
            expect(toast.error).toHaveBeenCalledTimes(1);
            expect(result).toEqual({ format: 'png', cardSpec: 'v3', includeSkills: false });
        } finally {
            errorSpy.mockRestore();
        }
    });
});
