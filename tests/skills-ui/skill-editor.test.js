// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach } from '@jest/globals';

describe('skill-editor — pure helpers', () => {
    let mod;

    beforeEach(async () => {
        mod = await import('../../public/scripts/skills/skill-editor.js');
    });

    test('parseFrontmatterShape validates required frontmatter structure and name characters', () => {
        const valid = mod.parseFrontmatterShape('---\nname: my_skill\ndescription: does the thing\n---\nbody\n');
        expect(valid).toMatchObject({ ok: true, name: 'my_skill', description: 'does the thing' });

        expect(mod.parseFrontmatterShape('no frontmatter here')).toMatchObject({ ok: false, error: expect.stringMatching(/frontmatter/) });
        expect(mod.parseFrontmatterShape('---\nname: foo\n')).toMatchObject({ ok: false, error: expect.stringMatching(/closed|closing/i) });
        expect(mod.parseFrontmatterShape('---\ndescription: only desc\n---\nbody')).toMatchObject({ ok: false, error: expect.stringMatching(/name/) });
        expect(mod.parseFrontmatterShape('---\nname: foo\n---\nbody')).toMatchObject({ ok: false, error: expect.stringMatching(/description/) });
        expect(mod.parseFrontmatterShape('---\nname: BAD NAME\ndescription: desc\n---\nbody')).toMatchObject({ ok: false, error: expect.stringMatching(/name/) });
    });

    test('defaultSkillTemplate produces a SKILL.md with valid frontmatter', () => {
        const tpl = mod.defaultSkillTemplate('weather_helper', 'Looks up weather forecasts');
        expect(tpl).toContain('name: weather_helper');
        expect(tpl).toContain('description: Looks up weather forecasts');
        const parsed = mod.parseFrontmatterShape(tpl);
        expect(parsed.ok).toBe(true);
        expect(parsed.name).toBe('weather_helper');
    });

    test('validateNewFilePath rejects traversal, absolute, illegal chars, and SKILL.md; accepts valid paths', () => {
        expect(mod.validateNewFilePath('').ok).toBe(false);
        expect(mod.validateNewFilePath('../escape.md').ok).toBe(false);
        expect(mod.validateNewFilePath('/absolute.md').ok).toBe(false);
        expect(mod.validateNewFilePath('weird:name').ok).toBe(false);
        expect(mod.validateNewFilePath('SKILL.md').ok).toBe(false);

        expect(mod.validateNewFilePath('references/note.md').ok).toBe(true);
        expect(mod.validateNewFilePath('scripts/run.py').ok).toBe(true);
        expect(mod.validateNewFilePath('a-b_c.txt').ok).toBe(true);
    });

    test('buildFileTreeHtml marks active file and protects SKILL.md from rename/delete actions', () => {
        const files = [
            { path: 'SKILL.md', size: 100, isBinary: false },
            { path: 'references/note.md', size: 40, isBinary: false },
        ];
        const html = mod.buildFileTreeHtml({
            files,
            activePath: 'references/note.md',
            t: (s) => s,
            esc: (s) => String(s),
        });
        expect(html).toContain('SKILL.md');
        expect(html).toContain('references/note.md');
        expect(html).toMatch(/data-file-active="true"[^>]*data-file-path="references\/note\.md"|data-file-path="references\/note\.md"[^>]*data-file-active="true"/);
        expect(html).toMatch(/data-editor-action="new-file"/);
        expect(html).toMatch(/data-editor-action="rename-file"[^>]*data-file-path="references\/note\.md"/);
        expect(html).toMatch(/data-editor-action="delete-file"[^>]*data-file-path="references\/note\.md"/);
        expect(html).not.toMatch(/data-editor-action="rename-file"[^>]*data-file-path="SKILL\.md"/);
        expect(html).not.toMatch(/data-editor-action="delete-file"[^>]*data-file-path="SKILL\.md"/);
    });

    test('buildEditorHtml renders editor mount slot when open and hides save when empty', () => {
        const html = mod.buildEditorHtml({
            content: 'hello world',
            path: 'SKILL.md',
            sha256: 'abc',
            t: (s) => s,
            esc: (s) => String(s).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]),
        });
        expect(html).toContain('SKILL.md');
        expect(html).toContain('data-editor-save');
        expect(html).toContain('data-editor-code');
        expect(html).not.toMatch(/<textarea/);

        const emptyHtml = mod.buildEditorHtml({
            content: '',
            path: null,
            sha256: '',
            t: (s) => s,
            esc: (s) => String(s),
        });
        expect(emptyHtml).not.toContain('data-editor-save');
    });
});
