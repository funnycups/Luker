import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from '@jest/globals';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = path.join(REPO_ROOT, '.github/scripts/release-notes.sh');

const tempDirs = [];

function createTempChangelog(content) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-release-notes-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'changelog.md');
    fs.writeFileSync(filePath, content, 'utf8');
    return filePath;
}

function runReleaseNotes(args) {
    return spawnSync('bash', [SCRIPT_PATH, ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
    });
}

afterEach(() => {
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe('release-notes.sh', () => {
    it('extracts target changelog section, adjusts headings, and appends Download Guide with substituted version', () => {
        const changelog = createTempChangelog([
            '# Changelog',
            '',
            '## Unreleased',
            '',
            '- Pending work',
            '',
            '## v2.11.0 (2026-12-10)',
            '',
            '### Client Apps',
            '',
            '#### iOS',
            '',
            '- Added Live Activity.',
            '',
            '## v2.10.0 (2026-12-01)',
            '',
            '### Platform',
            '',
            '- Older change.',
            '',
        ].join('\n'));

        const result = runReleaseNotes(['v2.11.0', changelog]);

        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');

        const out = result.stdout;
        expect(out).not.toContain('## v2.11.0 (2026-12-10)');
        expect(out).not.toContain('Pending work');
        expect(out).not.toContain('Older change.');

        expect(out).toContain('## Client Apps\n\n### iOS\n\n- Added Live Activity.');

        const bodyIndex = out.indexOf('- Added Live Activity.');
        const guideIndex = out.indexOf('## Download Guide');
        expect(guideIndex).toBeGreaterThan(bodyIndex);

        const guide = out.slice(guideIndex);
        expect(guide).toContain('app-*-release.apk');
        expect(guide).toContain('Luker-2.11.0-ios-unsigned.ipa');
        expect(guide).toContain('Luker-2.11.0-android-lite.apk');
        expect(guide).toContain('Luker-2.11.0-ios-lite-unsigned.ipa');
        expect(guide).not.toContain('<ver>');

        expect(guide).toMatch(/local Node\.js backend/i);
        expect(guide).toMatch(/only.*remote Luker server/i);
        expect(guide).toMatch(/alongside Full/i);

        expect(guide).toContain('app-arm64-v8a-release.apk');
        expect(guide).toContain('app-universal-release.apk');

        expect(guide).toMatch(/Desktop/i);
        expect(guide).toContain('https://luker.cups.moe/guide/harmonyos');
        expect(guide).toContain('--flavor full');
        expect(guide).toContain('--flavor lite');
    });

    it('accepts a version tag without a leading v prefix', () => {
        const changelog = createTempChangelog([
            '## v3.0.1-rc.1 (2026-12-20)',
            '',
            '### Fixes',
            '',
            '- Fixed release tag parsing.',
            '',
        ].join('\n'));

        const result = runReleaseNotes(['3.0.1-rc.1', changelog]);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('## Fixes\n\n- Fixed release tag parsing.');
        expect(result.stdout).toContain('Luker-3.0.1-rc.1-android-lite.apk');
        expect(result.stdout).toContain('Luker-3.0.1-rc.1-ios-unsigned.ipa');
        expect(result.stdout).toContain('Luker-3.0.1-rc.1-ios-lite-unsigned.ipa');
    });

    it('works against real docs/changelog.md for an existing release tag', () => {
        const result = runReleaseNotes(['v2.10.0']);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('## Documentation');
        expect(result.stdout).toContain('## Download Guide');
        expect(result.stdout).toContain('Luker-2.10.0-android-lite.apk');
        expect(result.stdout).toContain('Luker-2.10.0-ios-unsigned.ipa');
        expect(result.stdout).toContain('Luker-2.10.0-ios-lite-unsigned.ipa');
    });

    it('exits with code 2 when no arguments are passed', () => {
        const result = runReleaseNotes([]);

        expect(result.status).toBe(2);
        expect(result.stderr).toContain('usage:');
    });

    it('exits with code 1 when the changelog file does not exist', () => {
        const missingPath = path.join(os.tmpdir(), 'does-not-exist-luker-changelog.md');
        const result = runReleaseNotes(['v2.10.0', missingPath]);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`Changelog not found: ${missingPath}`);
    });

    it('exits with code 1 when the requested version is missing from the changelog', () => {
        const changelog = createTempChangelog([
            '## v2.10.0 (2026-12-01)',
            '',
            '- Existing entry.',
            '',
        ].join('\n'));

        const result = runReleaseNotes(['v9.9.9', changelog]);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('No \'## v9.9.9\' section');
    });

    it('exits with code 1 when the requested version section is empty', () => {
        const changelog = createTempChangelog([
            '## v2.11.0 (2026-12-10)',
            '',
            '   ',
            '',
            '## v2.10.0 (2026-12-01)',
            '',
            '- Existing entry.',
            '',
        ].join('\n'));

        const result = runReleaseNotes(['v2.11.0', changelog]);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Section \'## v2.11.0\'');
        expect(result.stderr).toContain('empty');
    });
});
