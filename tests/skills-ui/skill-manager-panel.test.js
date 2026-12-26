// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach } from '@jest/globals';

describe('skill-manager-panel — pure helpers', () => {
    let mod;

    beforeEach(async () => {
        mod = await import('../../public/scripts/skills/skill-manager-panel.js');
    });

    test('formatScopeLabel handles all scope kinds + unknowns', () => {
        expect(mod.formatScopeLabel({ kind: 'global' })).toBe('global');
        expect(mod.formatScopeLabel({ kind: 'preset', name: 'rp4' })).toBe('preset: rp4');
        expect(mod.formatScopeLabel({ kind: 'character', characterFile: 'Alice.png' })).toBe('character: Alice.png');
        expect(mod.formatScopeLabel(null)).toBe('unknown');
        expect(mod.formatScopeLabel({ kind: 'bogus' })).toBe('unknown');
    });

    test('scopesEqual compares by kind and sub-fields', () => {
        expect(mod.scopesEqual({ kind: 'global' }, { kind: 'global' })).toBe(true);
        expect(mod.scopesEqual({ kind: 'preset', name: 'b' }, { kind: 'preset', name: 'b' })).toBe(true);
        expect(mod.scopesEqual({ kind: 'preset', name: 'b' }, { kind: 'preset', name: 'c' })).toBe(false);
        expect(mod.scopesEqual({ kind: 'character', characterFile: 'x' }, { kind: 'character', characterFile: 'x' })).toBe(true);
        expect(mod.scopesEqual({ kind: 'global' }, { kind: 'character', characterFile: 'x' })).toBe(false);
        expect(mod.scopesEqual(null, { kind: 'global' })).toBe(false);
    });

    test('groupSkillsByScope orders global → preset → character and filterGroups narrows by key', () => {
        const flat = [
            { name: 'b', scope: { kind: 'character', characterFile: 'B.png' } },
            { name: 'a', scope: { kind: 'global' } },
            { name: 'c', scope: { kind: 'preset', name: 'rp' } },
            { name: 'd', scope: { kind: 'global' } },
        ];
        const grouped = mod.groupSkillsByScope(flat);
        expect(grouped).toHaveLength(3);
        expect(grouped[0].scope.kind).toBe('global');
        expect(grouped[0].skills.map(s => s.name)).toEqual(['a', 'd']);
        expect(grouped[1].scope.kind).toBe('preset');
        expect(grouped[2].scope.kind).toBe('character');

        expect(mod.filterGroups(grouped, 'global')).toHaveLength(1);
        expect(mod.filterGroups(grouped, 'all')).toHaveLength(3);
    });

    test('hasRenameCollision and hasMoveScopeCollision detect same-scope and destination-scope conflicts', () => {
        const skills = [
            { name: 'foo', scope: { kind: 'global' } },
            { name: 'bar', scope: { kind: 'global' } },
            { name: 'baz', scope: { kind: 'character', characterFile: 'C.png' } },
        ];
        expect(mod.hasRenameCollision(skills, { kind: 'global' }, 'foo', 'bar')).toBe(true);
        expect(mod.hasRenameCollision(skills, { kind: 'global' }, 'foo', 'baz')).toBe(false);
        expect(mod.hasRenameCollision(skills, { kind: 'global' }, 'foo', 'foo')).toBe(false);

        const shared = [
            { name: 'shared', scope: { kind: 'global' } },
            { name: 'shared', scope: { kind: 'preset', name: 'rp' } },
        ];
        expect(mod.hasMoveScopeCollision(shared, 'shared', { kind: 'global' }, { kind: 'preset', name: 'rp' })).toBe(true);
        expect(mod.hasMoveScopeCollision(shared, 'shared', { kind: 'global' }, { kind: 'character', characterFile: 'A.png' })).toBe(false);
        expect(mod.hasMoveScopeCollision(shared, 'shared', { kind: 'global' }, { kind: 'global' })).toBe(false);
    });

    test('inferImportFormat classifies embed JSON, invalid JSON, zip archives, and unsupported extensions', () => {
        const payload = JSON.stringify({
            version: 1,
            items: [{ bundleFormat: 'inline-files-v1', name: 'x', files: [] }],
        });
        expect(mod.inferImportFormat('skill.json', payload)).toMatchObject({ kind: 'embed-json', payload: { version: 1 } });
        expect(mod.inferImportFormat('skill.json', '{not json')).toMatchObject({ kind: 'unknown', reason: expect.stringMatching(/invalid JSON/) });
        expect(mod.inferImportFormat('skill.json', JSON.stringify({ foo: 'bar' }))).toMatchObject({ kind: 'unknown', reason: expect.stringMatching(/version: 1, items/) });

        const zip = mod.inferImportFormat('weather-helper.zip', new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
        expect(zip.kind).toBe('archive');
        expect(zip.defaultName).toBe('weather-helper');
        expect(zip.contentBase64.length).toBeGreaterThan(0);

        expect(mod.inferImportFormat('readme.txt', 'hello')).toMatchObject({ kind: 'unknown', reason: expect.stringMatching(/extension/) });
    });

    test('buildArchiveEmbedPayload and encodeBase64 construct valid archive embed payloads', () => {
        const p = mod.buildArchiveEmbedPayload('foo', 'YmFzZTY0', 'abc123');
        expect(p).toEqual({
            version: 1,
            items: [{ bundleFormat: 'archive-base64-v1', name: 'foo', contentBase64: 'YmFzZTY0', sha256: 'abc123' }],
        });
        const u = new Uint8Array([1, 2, 3]);
        expect(mod.encodeBase64(u)).toBe('AQID');
        expect(mod.encodeBase64(u.buffer)).toBe('AQID');
    });

    test('buildPanelHtml renders rows, empty state, and bundled tab mount point', () => {
        const t = (s) => s;
        const esc = (s) => String(s);
        const skills = [
            { name: 'alpha', description: 'first', fileCount: 2, scope: { kind: 'global' } },
            { name: 'beta', description: '', fileCount: 1, hasScripts: true, scope: { kind: 'preset', name: 'rp' } },
        ];
        const groups = mod.groupSkillsByScope(skills);
        const html = mod.buildPanelHtml(groups, [skills[0].scope, skills[1].scope], 'all', 'installed', t, esc);
        expect(html).toContain('alpha');
        expect(html).toContain('beta');
        expect(html).toContain('has scripts');
        expect(html).toContain('All scopes');
        expect(html).toContain('Import bundled');
        expect(html).toContain('Import from file');
        expect(html).toContain('Import from URL');
        expect(html).toContain('Create new');
        expect(html).toContain('data-skill-tab="installed"');
        expect(html).toContain('data-skill-tab="bundled"');

        expect(mod.buildPanelHtml([], [], 'all', 'installed', t, esc)).toContain('No skills installed');

        const bundledHtml = mod.buildPanelHtml(groups, [skills[0].scope], 'all', 'bundled', t, esc);
        expect(bundledHtml).toContain('luker_skill_manager_bundled_mount');
        expect(bundledHtml).not.toContain('Import bundled');
    });
});
