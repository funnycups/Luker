import { describe, expect, test } from '@jest/globals';
import {
    buildPartialDownloadPath,
    resolveAllowedTestUpdateOrigin,
    resolveUpdateFileName,
    validateInitialUpdateUrl,
    validateUpdateFileName,
} from '../desktop-app/update-download.js';

describe('desktop update URL and filename validation', () => {
    const officialUrl = 'https://github.com/funnycups/Luker/releases/download/v2.11.0/Luker-2.11.0-mac-arm64.dmg';

    test('validateInitialUpdateUrl accepts official GitHub Releases HTTPS URLs and approved loopback test origins', () => {
        expect(validateInitialUpdateUrl(officialUrl).href).toBe(officialUrl);
        expect(
            validateInitialUpdateUrl(
                'https://GITHUB.COM/FunnyCups/luker/releases/download/v2.11.0-rc.2/Luker-2.11.0-rc.2-win-x64.exe',
            ).hostname,
        ).toBe('github.com');

        const testOrigin = 'http://127.0.0.1:43210';
        expect(
            validateInitialUpdateUrl(`${testOrigin}/download/Luker-9.9.9-mac-arm64.dmg`, {
                allowedTestOrigin: testOrigin,
            }).href,
        ).toBe(`${testOrigin}/download/Luker-9.9.9-mac-arm64.dmg`);
    });

    test('validateInitialUpdateUrl rejects non-HTTPS, third-party hosts, other repos, and traversal', () => {
        const rejected = [
            '',
            'not-a-url',
            'file:///etc/passwd',
            'http://github.com/funnycups/Luker/releases/download/v2.11.0/Luker.dmg',
            'https://github.com:8443/funnycups/Luker/releases/download/v2.11.0/Luker.dmg',
            'https://user:pass@github.com/funnycups/Luker/releases/download/v2.11.0/Luker.dmg',
            'https://evil.example/funnycups/Luker/releases/download/v2.11.0/Luker.dmg',
            'https://github.com.evil.example/funnycups/Luker/releases/download/v2.11.0/Luker.dmg',
            'https://objects.githubusercontent.com/github-production-release-asset/Luker.dmg',
            'https://github.com/attacker/Luker/releases/download/v2.11.0/Luker.dmg',
            'https://github.com/funnycups/OtherRepo/releases/download/v2.11.0/Luker.dmg',
            'https://github.com/funnycups/Luker/archive/refs/tags/v2.11.0.zip',
            'https://github.com/funnycups/Luker/releases/download/',
            'https://github.com/funnycups/Luker/releases/download/v2.11.0',
            'https://github.com/funnycups/Luker/releases/download/v2.11.0/',
            'https://github.com/funnycups/Luker/releases/download/../../attacker/evil/releases/download/v1/x.exe',
            'https://github.com/funnycups/Luker/releases/download/v2.11.0/%2e%2e/x.exe',
            'https://github.com/funnycups/Luker/releases/download/v2.11.0/a%2fb.exe',
            'https://github.com/funnycups/Luker/releases/download/v2.11.0/%ZZ/x.exe',
        ];
        for (const candidate of rejected) {
            expect(() => validateInitialUpdateUrl(candidate)).toThrow();
        }
    });

    test('resolveAllowedTestUpdateOrigin only unlocks loopback stub origins when test env vars are set', () => {
        expect(resolveAllowedTestUpdateOrigin({})).toBeNull();
        expect(resolveAllowedTestUpdateOrigin({
            LUKER_DESKTOP_SKIP_OPEN_INSTALLER: '1',
        })).toBeNull();
        expect(resolveAllowedTestUpdateOrigin({
            LUKER_GITHUB_API_BASE: 'http://127.0.0.1:43210',
        })).toBeNull();
        expect(resolveAllowedTestUpdateOrigin({
            LUKER_DESKTOP_SKIP_OPEN_INSTALLER: '1',
            LUKER_GITHUB_API_BASE: 'https://evil.example',
        })).toBeNull();
        expect(resolveAllowedTestUpdateOrigin({
            LUKER_DESKTOP_SKIP_OPEN_INSTALLER: '1',
            LUKER_GITHUB_API_BASE: 'http://user:pass@127.0.0.1:43210',
        })).toBeNull();

        expect(resolveAllowedTestUpdateOrigin({
            LUKER_DESKTOP_SKIP_OPEN_INSTALLER: '1',
            LUKER_GITHUB_API_BASE: 'http://127.0.0.1:43210/api',
        })).toBe('http://127.0.0.1:43210');
        expect(resolveAllowedTestUpdateOrigin({
            LUKER_DESKTOP_SKIP_OPEN_INSTALLER: '1',
            LUKER_GITHUB_API_BASE: 'http://localhost:8080',
        })).toBe('http://localhost:8080');
        expect(resolveAllowedTestUpdateOrigin({
            LUKER_DESKTOP_SKIP_OPEN_INSTALLER: '1',
            LUKER_GITHUB_API_BASE: 'http://[::1]:8080',
        })).toBe('http://[::1]:8080');
    });

    test('validateUpdateFileName rejects empty, path separators, ADS colons, control chars, and Windows reserved names', () => {
        expect(validateUpdateFileName('Luker-2.11.0-mac-arm64.dmg')).toBe('Luker-2.11.0-mac-arm64.dmg');
        expect(validateUpdateFileName('COM0.exe')).toBe('COM0.exe');
        expect(validateUpdateFileName('CONSOLE.dmg')).toBe('CONSOLE.dmg');

        const rejected = [
            '',
            '   ',
            '.',
            '..',
            '/',
            'sub/dir/Luker-2.11.0-win-x64.exe',
            '../evil.exe',
            '..\\evil.exe',
            'installer.exe:zone.identifier',
            'C:evil.exe',
            'bad\u0000name.dmg',
            'bad\nname.dmg',
            'bad\rname.dmg',
            'bad\u001fname.dmg',
            'bad\u007fname.dmg',
            'CON',
            'con',
            'PRN',
            'AUX',
            'NUL',
            'NUL.txt',
            'nul.tar.gz',
            'AUX .dmg',
            'COM1',
            'com9.exe',
            'LPT1',
            'lpt9.dmg',
        ];
        for (const name of rejected) {
            expect(() => validateUpdateFileName(name)).toThrow();
        }
    });

    test('resolveUpdateFileName locks saved filename to URL pathname tail and blocks extension renaming', () => {
        const parsed = validateInitialUpdateUrl(officialUrl);
        expect(resolveUpdateFileName(parsed)).toBe('Luker-2.11.0-mac-arm64.dmg');
        expect(resolveUpdateFileName(parsed, 'Luker-2.11.0-mac-arm64.dmg')).toBe('Luker-2.11.0-mac-arm64.dmg');

        const stubUrl = validateInitialUpdateUrl('http://127.0.0.1:43210/download/Luker-9.9.9-mac-arm64.dmg', {
            allowedTestOrigin: 'http://127.0.0.1:43210',
        });
        expect(resolveUpdateFileName(stubUrl, 'Luker-9.9.9-mac-arm64.dmg')).toBe('Luker-9.9.9-mac-arm64.dmg');

        const checksumUrl = validateInitialUpdateUrl(
            'https://github.com/funnycups/Luker/releases/download/v2.11.0/SHA256SUMS.txt',
        );
        expect(() => resolveUpdateFileName(checksumUrl, 'payload.terminal')).toThrow(/does not match/i);
        expect(() => resolveUpdateFileName(checksumUrl, 'payload.exe')).toThrow(/does not match/i);
        expect(() => resolveUpdateFileName(parsed, '../Luker-2.11.0-mac-arm64.dmg')).toThrow();
        expect(() => resolveUpdateFileName(
            new URL('https://github.com/funnycups/Luker/releases/download/v2.11.0/CON.exe'),
        )).toThrow();
    });

    test('buildPartialDownloadPath produces unique sibling .part paths for concurrent downloads', () => {
        const finalPath = '/tmp/updates/Luker-2.11.0.dmg';
        const first = buildPartialDownloadPath(finalPath);
        const second = buildPartialDownloadPath(finalPath);
        expect(first).not.toBe(second);
        expect(first.startsWith(`${finalPath}.`)).toBe(true);
        expect(first.endsWith('.part')).toBe(true);
        expect(second.startsWith(`${finalPath}.`)).toBe(true);
        expect(second.endsWith('.part')).toBe(true);
    });
});
