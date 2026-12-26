import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';

import {
    buildRedirectHtml,
    emitRedirectFiles,
    resolveRedirectTarget,
} from '../.vitepress/redirects.mjs';

function extractInlineScript(html) {
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(match, 'Redirect HTML must contain an inline <script> block');
    return match[1];
}

describe('resolveRedirectTarget', () => {
    it('resolves root English file routes with .html extension', () => {
        assert.equal(
            resolveRedirectTarget('', 'core/settings/user-settings'),
            '/core/settings/user-settings.html',
        );
    });

    it('resolves localized file routes without double slashes', () => {
        assert.equal(
            resolveRedirectTarget('zh-CN', 'extensions/regex/scope'),
            '/zh-CN/extensions/regex/scope.html',
        );
        assert.equal(
            resolveRedirectTarget('/zh-CN/', '/extensions/regex/scope'),
            '/zh-CN/extensions/regex/scope.html',
        );
    });

    it('resolves trailing-slash directory index routes without appending .html', () => {
        assert.equal(
            resolveRedirectTarget('', 'advanced/cardapp/'),
            '/advanced/cardapp/',
        );
        assert.equal(
            resolveRedirectTarget('zh-TW', 'advanced/orchestrator/'),
            '/zh-TW/advanced/orchestrator/',
        );
        assert.equal(
            resolveRedirectTarget('/zh-TW/', '/advanced/orchestrator/'),
            '/zh-TW/advanced/orchestrator/',
        );
    });

    it('never produces double slashes in any normalized route', () => {
        const samples = [
            resolveRedirectTarget('', '//getting-started/what-is-luker'),
            resolveRedirectTarget('zh-CN', '//core/presets/'),
            resolveRedirectTarget('/zh-TW/', '//operations/architecture/overview.html'),
        ];
        for (const url of samples) {
            assert.ok(!url.includes('//'), `Unexpected double slash in ${url}`);
        }
    });
});

describe('buildRedirectHtml', () => {
    it('includes canonical link, meta refresh, and script preserving search and encoded hash', () => {
        const target = '/zh-CN/core/settings/user-settings.html';
        const html = buildRedirectHtml(target);

        assert.match(html, /<meta\s+http-equiv="refresh"\s+content="0;\s*url=\/zh-CN\/core\/settings\/user-settings\.html"/i);
        assert.match(html, /<link\s+rel="canonical"\s+href="\/zh-CN\/core\/settings\/user-settings\.html"/i);
        assert.ok(html.includes('window.location.replace'));
        assert.ok(html.includes('window.location.search'));
        assert.ok(html.includes('window.location.hash'));

        // Execute inline script in an isolated VM context to verify Review Focus #4
        const script = extractInlineScript(html);
        const encodedHash = '#' + encodeURIComponent('备份、迁移与存储');
        let replacedWith = null;
        vm.runInNewContext(script, {
            window: {
                location: {
                    search: '?mode=quick',
                    hash: encodedHash,
                    replace(url) {
                        replacedWith = url;
                    },
                },
            },
        });
        assert.equal(replacedWith, `${target}?mode=quick${encodedHash}`);
        assert.ok(!replacedWith.includes('//'));
    });

    it('preserves query params cleanly when hash is empty', () => {
        const target = '/extensions/regex/scope.html';
        const html = buildRedirectHtml(target);
        const script = extractInlineScript(html);
        let replacedWith = null;
        vm.runInNewContext(script, {
            window: {
                location: {
                    search: '?mode=quick',
                    hash: '',
                    replace(url) {
                        replacedWith = url;
                    },
                },
            },
        });
        assert.equal(replacedWith, '/extensions/regex/scope.html?mode=quick');
    });
});

describe('emitRedirectFiles', () => {
    it('writes file and directory-index redirects across all 3 locales without overwriting existing pages', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-redirects-test-'));
        try {
            // Seed a pre-existing real page that must NOT be overwritten
            const existingPath = path.join(tmpDir, 'features', 'existing-real-page.html');
            fs.mkdirSync(path.dirname(existingPath), { recursive: true });
            fs.writeFileSync(existingPath, '<html>REAL PAGE</html>', 'utf-8');

            const map = {
                'features/regex-scope': 'extensions/regex/scope',
                'features/orchestrator/': 'advanced/orchestrator/',
                'features/existing-real-page': 'core/connections',
            };

            const count = emitRedirectFiles(tmpDir, map);
            // 3 routes * 3 locales = 9, minus 1 pre-existing real page = 8
            assert.equal(count, 8);

            // Real page remains untouched
            assert.equal(fs.readFileSync(existingPath, 'utf-8'), '<html>REAL PAGE</html>');

            // File route emitted for all 3 locales
            for (const [locale, expectedTarget] of [
                ['', '/extensions/regex/scope.html'],
                ['zh-CN', '/zh-CN/extensions/regex/scope.html'],
                ['zh-TW', '/zh-TW/extensions/regex/scope.html'],
            ]) {
                const filePath = path.join(tmpDir, locale, 'features', 'regex-scope.html');
                assert.ok(fs.existsSync(filePath), `Expected redirect file at ${filePath}`);
                const html = fs.readFileSync(filePath, 'utf-8');
                assert.ok(html.includes(expectedTarget), `Expected ${expectedTarget} in ${filePath}`);
            }

            // Directory index route emitted as .../index.html for all 3 locales
            for (const [locale, expectedTarget] of [
                ['', '/advanced/orchestrator/'],
                ['zh-CN', '/zh-CN/advanced/orchestrator/'],
                ['zh-TW', '/zh-TW/advanced/orchestrator/'],
            ]) {
                const filePath = path.join(tmpDir, locale, 'features', 'orchestrator', 'index.html');
                assert.ok(fs.existsSync(filePath), `Expected directory index redirect at ${filePath}`);
                const html = fs.readFileSync(filePath, 'utf-8');
                assert.ok(html.includes(expectedTarget), `Expected ${expectedTarget} in ${filePath}`);
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('rejects self-looping redirects (including foo -> foo/ and foo/ -> foo)', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-redirects-loop-'));
        try {
            assert.throws(
                () => emitRedirectFiles(tmpDir, { 'advanced/workbench': 'advanced/workbench/' }),
                /self-loop/i,
            );
            assert.throws(
                () => emitRedirectFiles(tmpDir, { 'advanced/workbench/': 'advanced/workbench' }),
                /self-loop/i,
            );
            assert.throws(
                () => emitRedirectFiles(tmpDir, { 'core/connections': 'core/connections' }),
                /self-loop/i,
            );
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('never emits <route>.html when <route>/index.html already exists, or vice versa', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-redirects-collision-'));
        try {
            const dirIndexPage = path.join(tmpDir, 'advanced', 'workbench', 'index.html');
            fs.mkdirSync(path.dirname(dirIndexPage), { recursive: true });
            fs.writeFileSync(dirIndexPage, '<html>REAL INDEX PAGE</html>', 'utf-8');

            const filePage = path.join(tmpDir, 'core', 'connections.html');
            fs.mkdirSync(path.dirname(filePage), { recursive: true });
            fs.writeFileSync(filePage, '<html>REAL FILE PAGE</html>', 'utf-8');

            const count = emitRedirectFiles(
                tmpDir,
                {
                    'advanced/workbench': 'getting-started/what-is-luker',
                    'core/connections/': 'getting-started/what-is-luker',
                },
                [''],
            );
            assert.equal(count, 0);
            assert.equal(fs.existsSync(path.join(tmpDir, 'advanced', 'workbench.html')), false);
            assert.equal(fs.existsSync(path.join(tmpDir, 'core', 'connections', 'index.html')), false);
            assert.equal(fs.readFileSync(dirIndexPage, 'utf-8'), '<html>REAL INDEX PAGE</html>');
            assert.equal(fs.readFileSync(filePage, 'utf-8'), '<html>REAL FILE PAGE</html>');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('real docs/.vitepress/redirects.json contains zero self-loops', () => {
        const map = JSON.parse(
            fs.readFileSync(new URL('../.vitepress/redirects.json', import.meta.url), 'utf-8'),
        );
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-redirects-real-'));
        try {
            const written = emitRedirectFiles(tmpDir, map, ['']);
            assert.equal(written, Object.keys(map).length);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
