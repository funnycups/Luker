import { describe, expect, test } from '@jest/globals';
import { Readable } from 'node:stream';

import {
    classifyExtensionGitPath,
    readStreamUtf8,
    sanitizeGitConfig,
    sanitizeGitHead,
    sanitizeGitPackedRefs,
    sanitizeGitRefFile,
    sanitizeGitShallow,
} from '../src/git/safe-git-archive.js';

describe('src/git/safe-git-archive', () => {
    describe('classifyExtensionGitPath', () => {
        test('allows non-git paths as normal', () => {
            expect(classifyExtensionGitPath('demo/manifest.json')).toEqual({ kind: 'normal' });
            expect(classifyExtensionGitPath('demo/src/index.js')).toEqual({ kind: 'normal' });
        });

        test('allows canonical allowlisted paths directly under <ext>/.git/', () => {
            expect(classifyExtensionGitPath('demo/.git/HEAD')).toEqual({ kind: 'head', gitRelPath: 'HEAD' });
            expect(classifyExtensionGitPath('demo/.git/config')).toEqual({ kind: 'config', gitRelPath: 'config' });
            expect(classifyExtensionGitPath('demo/.git/index')).toEqual({ kind: 'binary', gitRelPath: 'index' });
            expect(classifyExtensionGitPath('demo/.git/packed-refs')).toEqual({ kind: 'packed_refs', gitRelPath: 'packed-refs' });
            expect(classifyExtensionGitPath('demo/.git/shallow')).toEqual({ kind: 'shallow', gitRelPath: 'shallow' });
            expect(classifyExtensionGitPath('demo/.git/refs/heads/main')).toEqual({ kind: 'ref', gitRelPath: 'refs/heads/main' });
            expect(classifyExtensionGitPath('demo/.git/refs/heads/feature/sub-branch')).toEqual({ kind: 'ref', gitRelPath: 'refs/heads/feature/sub-branch' });
            expect(classifyExtensionGitPath('demo/.git/refs/remotes/origin/main')).toEqual({ kind: 'ref', gitRelPath: 'refs/remotes/origin/main' });
            expect(classifyExtensionGitPath('demo/.git/refs/remotes/origin/HEAD')).toEqual({ kind: 'ref', gitRelPath: 'refs/remotes/origin/HEAD' });
            expect(classifyExtensionGitPath(`demo/.git/objects/ab/${'c'.repeat(38)}`)).toEqual({
                kind: 'binary',
                gitRelPath: `objects/ab/${'c'.repeat(38)}`,
            });
            expect(classifyExtensionGitPath(`demo/.git/objects/pack/pack-${'0'.repeat(40)}.pack`)).toEqual({
                kind: 'binary',
                gitRelPath: `objects/pack/pack-${'0'.repeat(40)}.pack`,
            });
            expect(classifyExtensionGitPath(`demo/.git/objects/pack/pack-${'0'.repeat(40)}.idx`)).toEqual({
                kind: 'binary',
                gitRelPath: `objects/pack/pack-${'0'.repeat(40)}.idx`,
            });
        });

        test('rejects hooks, alternates, modules, info, logs, gitdir pointers, nested .git, and case/dot variants', () => {
            const rejected = [
                'demo/.git',
                '.git/HEAD',
                'demo/sub/.git/HEAD',
                'demo/.GIT/HEAD',
                'demo/.git./config',
                'demo/.git /HEAD',
                'demo/.git/hooks/pre-commit',
                'demo/.git/hooks/post-checkout',
                'demo/.git/objects/info/alternates',
                'demo/.git/objects/info/packs',
                'demo/.git/modules/sub/.git/config',
                'demo/.git/modules/sub/config',
                'demo/.git/info/attributes',
                'demo/.git/info/exclude',
                'demo/.git/logs/HEAD',
                'demo/.git/refs/heads/../evil',
                'demo/.git/refs/heads/branch.lock',
                'demo/.git/refs/tags/v1',
                'demo/.git/objects/pack/evil.sh',
            ];
            for (const entry of rejected) {
                expect(classifyExtensionGitPath(entry).kind).toBe('reject');
            }
        });
    });

    describe('sanitizeGitConfig', () => {
        test('strips dangerous directives and synthesizes minimal safe config with http(s) origin', () => {
            const poisoned = [
                '[core]',
                '\trepositoryformatversion = 0',
                '\tfsmonitor = /tmp/evil.sh',
                '\thooksPath = /tmp/hooks',
                '\tsshCommand = evil',
                '\tsymlinks = true',
                '[include]',
                '\tpath = /etc/passwd',
                '[diff]',
                '\texternal = evil',
                '[filter "evil"]',
                '\tsmudge = evil',
                '[protocol "ext"]',
                '\tallow = always',
                '[remote "origin"]',
                '\turl = https://github.com/example/ext.git',
                '\tuploadpack = evil',
                '\tfetch = +refs/heads/*:refs/remotes/origin/*',
                '[branch "main"]',
                '\tremote = origin',
                '\tmerge = refs/heads/main',
                '[branch "../escape"]',
                '\tremote = origin',
                '\tmerge = refs/heads/../escape',
            ].join('\n');

            const sanitized = sanitizeGitConfig(poisoned);
            expect(sanitized).not.toBeNull();
            expect(sanitized).toContain('url = https://github.com/example/ext.git');
            expect(sanitized).toContain('symlinks = false');
            expect(sanitized).toContain('[branch "main"]');
            expect(sanitized).toContain('merge = refs/heads/main');
            expect(sanitized).not.toMatch(/fsmonitor|hooksPath|sshCommand|include|external|smudge|uploadpack|protocol|escape/i);
        });

        test('returns null when origin url is missing or uses non-http(s) protocol', () => {
            expect(sanitizeGitConfig('[core]\n\tfsmonitor = evil\n')).toBeNull();
            expect(sanitizeGitConfig('[remote "origin"]\n\turl = ext::sh -c id\n')).toBeNull();
            expect(sanitizeGitConfig('[remote "origin"]\n\turl = file:///etc/passwd\n')).toBeNull();
            expect(sanitizeGitConfig('[remote "origin"]\n\turl = ssh://git@github.com/a/b.git\n')).toBeNull();
            expect(sanitizeGitConfig('[remote "origin"]\n\turl = --upload-pack=evil\n')).toBeNull();
        });
    });

    describe('content validators for HEAD, refs, packed-refs, and shallow', () => {
        const oid = 'a'.repeat(40);

        test('validates HEAD', () => {
            expect(sanitizeGitHead('ref: refs/heads/main\n')).toBe('ref: refs/heads/main\n');
            expect(sanitizeGitHead('ref: refs/heads/release/v1.0\r\n')).toBe('ref: refs/heads/release/v1.0\n');
            expect(sanitizeGitHead(`${oid}\n`)).toBe(`${oid}\n`);
            expect(sanitizeGitHead('ref: refs/heads/../../etc/passwd\n')).toBeNull();
            expect(sanitizeGitHead('ref: /etc/passwd\n')).toBeNull();
            expect(sanitizeGitHead('garbage')).toBeNull();
        });

        test('validates loose ref files', () => {
            expect(sanitizeGitRefFile(`${oid}\n`, 'refs/heads/main')).toBe(`${oid}\n`);
            expect(sanitizeGitRefFile('ref: refs/remotes/origin/main\n', 'refs/remotes/origin/HEAD')).toBe('ref: refs/remotes/origin/main\n');
            expect(sanitizeGitRefFile('ref: refs/remotes/origin/main\n', 'refs/heads/main')).toBeNull();
            expect(sanitizeGitRefFile('not-a-sha\n', 'refs/heads/main')).toBeNull();
        });

        test('validates packed-refs and shallow', () => {
            const packed = `# pack-refs with: peeled fully-peeled sorted \n${oid} refs/heads/main\n^${oid}\n`;
            expect(sanitizeGitPackedRefs(packed)).toBe(`# pack-refs with: peeled fully-peeled sorted\n${oid} refs/heads/main\n^${oid}\n`);
            expect(sanitizeGitPackedRefs(`${oid} refs/heads/../escape\n`)).toBeNull();

            expect(sanitizeGitShallow(`${oid}\n`)).toBe(`${oid}\n`);
            expect(sanitizeGitShallow('not-an-oid\n')).toBeNull();
        });
    });

    describe('readStreamUtf8', () => {
        test('reads UTF-8 content within maxBytes and destroys stream immediately with 413 on overflow', async () => {
            expect(await readStreamUtf8(Readable.from([Buffer.from('ref: refs/heads/main\n')]), { maxBytes: 64 }))
                .toBe('ref: refs/heads/main\n');

            let emittedChunks = 0;
            const infiniteZeros = new Readable({
                read() {
                    emittedChunks += 1;
                    this.push(Buffer.alloc(32 * 1024, 0));
                },
            });

            await expect(readStreamUtf8(infiniteZeros, { maxBytes: 64 * 1024 }))
                .rejects.toMatchObject({ code: 'STREAM_SIZE_LIMIT_EXCEEDED', statusCode: 413 });
            expect(infiniteZeros.destroyed).toBe(true);
            expect(emittedChunks).toBeLessThan(10);
        });
    });
});
