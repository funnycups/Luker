// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach } from '@jest/globals';

describe('bundled-browser — pure helpers', () => {
    let mod;

    beforeEach(async () => {
        mod = await import('../../public/scripts/skills/bundled-browser.js');
    });

    test('computeInstallStates marks installed_match when hash matches local', () => {
        const bundled = [
            { name: 'alpha', installedHash: 'hash-A', fileCount: 1, totalBytes: 100, description: 'a' },
        ];
        const installed = [
            { name: 'alpha', scope: { kind: 'global' }, installedHash: 'hash-A' },
        ];
        const rows = mod.computeInstallStates(bundled, installed);
        expect(rows).toHaveLength(1);
        expect(rows[0].state).toBe('installed_match');
        expect(rows[0].name).toBe('alpha');
        expect(rows[0].installedHash).toBe('hash-A');
    });

    test('computeInstallStates marks installed_differ when hashes differ', () => {
        const bundled = [
            { name: 'beta', installedHash: 'hash-NEW', fileCount: 1, totalBytes: 100, description: 'b' },
        ];
        const installed = [
            { name: 'beta', scope: { kind: 'global' }, installedHash: 'hash-OLD' },
        ];
        const rows = mod.computeInstallStates(bundled, installed);
        expect(rows[0].state).toBe('installed_differ');
        expect(rows[0].localHash).toBe('hash-OLD');
    });

    test('computeInstallStates marks not_installed when name absent locally', () => {
        const bundled = [
            { name: 'gamma', installedHash: 'h', fileCount: 1, totalBytes: 50, description: '' },
        ];
        const rows = mod.computeInstallStates(bundled, []);
        expect(rows[0].state).toBe('not_installed');
    });

    test('computeInstallStates only considers global-scope local skills', () => {
        const bundled = [
            { name: 'delta', installedHash: 'h', fileCount: 1, totalBytes: 50, description: '' },
        ];
        const installed = [
            { name: 'delta', scope: { kind: 'character', characterFile: 'A.png' }, installedHash: 'h' },
        ];
        const rows = mod.computeInstallStates(bundled, installed);
        expect(rows[0].state).toBe('not_installed');
    });

    test('computeInstallStates is empty when bundled[] is empty', () => {
        expect(mod.computeInstallStates([], [{ name: 'x', scope: { kind: 'global' } }])).toEqual([]);
        expect(mod.computeInstallStates(null, null)).toEqual([]);
    });

    test('sortBundledRows orders not_installed → installed_differ → installed_match, then by name', () => {
        const rows = [
            { name: 'b-match', state: 'installed_match' },
            { name: 'a-differ', state: 'installed_differ' },
            { name: 'c-match', state: 'installed_match' },
            { name: 'd-new', state: 'not_installed' },
            { name: 'a-new', state: 'not_installed' },
        ];
        const sorted = mod.sortBundledRows(rows);
        expect(sorted.map(r => r.name)).toEqual([
            'a-new', 'd-new',
            'a-differ',
            'b-match', 'c-match',
        ]);
    });

    test('buildBundledTableHtml renders one row per bundled skill with state badge', () => {
        const t = (s) => s;
        const esc = (s) => String(s);
        const rows = [
            { name: 'alpha', state: 'installed_match', description: 'a desc', fileCount: 2, totalBytes: 200 },
            { name: 'beta', state: 'installed_differ', description: 'b desc', fileCount: 3, totalBytes: 300, localHash: 'oh' },
            { name: 'gamma', state: 'not_installed', description: '', fileCount: 1, totalBytes: 50 },
        ];
        const html = mod.buildBundledTableHtml(rows, t, esc);
        expect(html).toContain('alpha');
        expect(html).toContain('beta');
        expect(html).toContain('gamma');
        expect(html).toContain('Installed');
        expect(html).toContain('Differs');
        expect(html).toContain('Not installed');
        expect(html).toContain('Install all bundled');
        expect(html).toContain('Refresh');
        expect(html).toMatch(/data-bundled-action="install"[^>]*data-bundled-name="gamma"/);
        const alphaRowMatch = /data-bundled-name="alpha"[\s\S]*?<\/tr>/.exec(html);
        expect(alphaRowMatch).toBeTruthy();
        expect(alphaRowMatch[0]).not.toMatch(/data-bundled-action="install"/);
    });

    test('buildBundledTableHtml empty state', () => {
        const html = mod.buildBundledTableHtml([], (s) => s, (s) => String(s));
        expect(html).toContain('No bundled skills');
        expect(html).toMatch(/bundled/i);
    });

    test('describeBundledImportResult distinguishes empty, up-to-date, and real imports', () => {
        const empty = mod.describeBundledImportResult({ installed: 0, replaced: 0, alreadyInstalled: 0 });
        expect(empty.level).toBe('info');
        expect(empty.text).toMatch(/no bundled/i);

        const upToDate = mod.describeBundledImportResult({ installed: 0, replaced: 0, alreadyInstalled: 3 });
        expect(upToDate.level).toBe('info');
        expect(upToDate.text).toMatch(/already up to date|already match|already/i);
        expect(upToDate.text).toContain('3');

        const imported = mod.describeBundledImportResult({ installed: 2, replaced: 1, alreadyInstalled: 4 });
        expect(imported.level).toBe('success');
        expect(imported.text).toContain('2');
        expect(imported.text).toContain('1');
        expect(imported.text).toContain('4');

        const legacy = mod.describeBundledImportResult({ installed: 1, replaced: 0 });
        expect(legacy.level).toBe('success');
    });
});
