// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach } from '@jest/globals';

describe('skill-chips — pure helpers', () => {
    let mod;

    beforeEach(async () => {
        mod = await import('../../public/scripts/skills/skill-chips.js');
    });

    test('chipKindFor classifies inherit, visible, deny, and missing names', () => {
        expect(mod.chipKindFor('+', { visible: ['+', 'foo'], deny: [] })).toBe('inherit');
        expect(mod.chipKindFor('foo', { visible: ['foo'], deny: [] })).toBe('visible');
        expect(mod.chipKindFor('bar', { visible: [], deny: ['bar'] })).toBe('deny');
        expect(mod.chipKindFor('missing', { visible: [], deny: [] })).toBe(null);
    });

    test('isInstalled checks availableSkills and treats "+" sentinel as installed', () => {
        const skills = [{ name: 'foo' }, { name: 'bar' }];
        expect(mod.isInstalled('foo', skills)).toBe(true);
        expect(mod.isInstalled('missing', skills)).toBe(false);
        expect(mod.isInstalled('+', [])).toBe(true);
    });

    test('computeAddOptions returns available skills minus already-added and excludes "+"', () => {
        const avail = [{ name: 'foo' }, { name: 'bar' }, { name: 'baz' }, { name: 'qux' }];
        expect(mod.computeAddOptions({ visible: ['foo'], deny: ['bar'] }, avail).map(s => s.name).sort())
            .toEqual(['baz', 'qux']);
        expect(mod.computeAddOptions(undefined, [{ name: 'a' }, { name: 'b' }]).map(s => s.name).sort())
            .toEqual(['a', 'b']);
        expect(mod.computeAddOptions({ visible: ['+'], deny: [] }, [{ name: 'a' }]).map(s => s.name))
            .toEqual(['a']);
    });

    test('chipClasses assigns visible, deny, inherit, and missing classes accurately', () => {
        expect(mod.chipClasses({ name: 'foo', kind: 'visible', installed: true })).toContain('luker_skill_chip_visible');
        expect(mod.chipClasses({ name: 'foo', kind: 'deny', installed: true })).toContain('luker_skill_chip_deny');
        expect(mod.chipClasses({ name: '+', kind: 'inherit', installed: true })).toContain('luker_skill_chip_inherit');
        expect(mod.chipClasses({ name: 'missing', kind: 'visible', installed: false })).toContain('luker_skill_chip_missing');
        expect(mod.chipClasses({ name: 'foo', kind: 'visible', installed: true })).not.toContain('luker_skill_chip_missing');
    });

    test('renderSkillChipsHtml renders visible, deny, inherit, missing, empty, and escapes XSS', () => {
        const html = mod.renderSkillChipsHtml({
            value: { visible: ['alpha'], deny: ['beta'] },
            availableSkills: [{ name: 'alpha' }, { name: 'beta' }, { name: 'gamma' }],
        });
        expect(html).toContain('alpha');
        expect(html).toContain('beta');
        expect(html).toContain('luker_skill_chip_visible');
        expect(html).toContain('luker_skill_chip_deny');
        expect(html).toContain('data-skill-chip-action="toggle"');
        expect(html).toContain('data-skill-chip-action="remove"');

        const inheritHtml = mod.renderSkillChipsHtml({
            value: { visible: ['+', 'alpha'], deny: [] },
            inheritFrom: { visible: ['shared-rule'], deny: [] },
            availableSkills: [{ name: 'shared-rule' }, { name: 'alpha' }],
        });
        expect(inheritHtml).toContain('luker_skill_chip_inherit');
        expect(inheritHtml).toContain('data-skill-chip-name="+"');
        expect(inheritHtml).toMatch(/inherit/i);
        expect(inheritHtml).not.toContain('data-skill-chip-action="add-inherit"');

        const addInheritHtml = mod.renderSkillChipsHtml({
            value: { visible: ['method-x'], deny: [] },
            inheritFrom: { visible: ['baseline'], deny: [] },
            availableSkills: [{ name: 'baseline' }, { name: 'method-x' }, { name: 'extra' }],
        });
        expect(addInheritHtml).toContain('data-skill-chip-action="add-inherit"');

        const modeHtml = mod.renderSkillChipsHtml({
            value: { visible: ['foo'], deny: [] },
            availableSkills: [{ name: 'foo' }],
        });
        expect(modeHtml).not.toContain('data-skill-chip-action="add-inherit"');

        const missingHtml = mod.renderSkillChipsHtml({
            value: { visible: ['ghost-skill'], deny: [] },
            availableSkills: [],
        });
        expect(missingHtml).toContain('luker_skill_chip_missing');
        expect(missingHtml).toMatch(/title="[^"]*not installed/i);

        const emptyHtml = mod.renderSkillChipsHtml({
            value: { visible: [], deny: [] },
            availableSkills: [{ name: 'a' }],
        });
        expect(emptyHtml).toContain('data-skill-chip-action="open-add"');
        expect(emptyHtml).not.toContain('luker_skill_chip_visible');
        expect(emptyHtml).not.toContain('luker_skill_chip_deny');

        const xssHtml = mod.renderSkillChipsHtml({
            value: { visible: ['<script>'], deny: [] },
            availableSkills: [{ name: '<script>' }],
        });
        expect(xssHtml).not.toContain('<script>');
        expect(xssHtml).toMatch(/&lt;script&gt;/);
    });
});

describe('skill-chips — mutation helpers', () => {
    let mod;

    beforeEach(async () => {
        mod = await import('../../public/scripts/skills/skill-chips.js');
    });

    test('applyChipToggle moves between visible and deny immutably and leaves "+" unchanged', () => {
        const value = { visible: ['foo'], deny: [] };
        const toDeny = mod.applyChipToggle(value, 'foo');
        expect(toDeny).toEqual({ visible: [], deny: ['foo'] });
        expect(value.visible).toEqual(['foo']);
        expect(toDeny).not.toBe(value);

        expect(mod.applyChipToggle({ visible: [], deny: ['foo'] }, 'foo')).toEqual({ visible: ['foo'], deny: [] });
        expect(mod.applyChipToggle({ visible: ['+', 'foo'], deny: [] }, '+')).toEqual({ visible: ['+', 'foo'], deny: [] });
    });

    test('applyChipRemove removes from visible, deny, and "+" sentinel', () => {
        expect(mod.applyChipRemove({ visible: ['foo', 'bar'], deny: [] }, 'foo').visible).toEqual(['bar']);
        expect(mod.applyChipRemove({ visible: [], deny: ['foo', 'bar'] }, 'foo').deny).toEqual(['bar']);
        expect(mod.applyChipRemove({ visible: ['+', 'foo'], deny: [] }, '+').visible).toEqual(['foo']);
    });

    test('applyChipAdd appends to visible, puts "+" first, ignores duplicates, and normalizes undefined', () => {
        expect(mod.applyChipAdd({ visible: ['foo'], deny: [] }, 'bar').visible).toEqual(['foo', 'bar']);
        const withInherit = mod.applyChipAdd({ visible: ['foo'], deny: [] }, '+');
        expect(withInherit.visible[0]).toBe('+');
        expect(withInherit.visible).toContain('foo');
        expect(mod.applyChipAdd({ visible: ['foo'], deny: [] }, 'foo').visible).toEqual(['foo']);
        expect(mod.applyChipAdd(undefined, 'foo')).toEqual({ visible: ['foo'], deny: [] });
    });
});
