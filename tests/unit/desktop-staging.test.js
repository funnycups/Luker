import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, test } from '@jest/globals';

import { GRACEFUL_FS_PRELOAD, parseDesktopBuildArgs } from '../../desktop-app/scripts/build-desktop.mjs';
import { copyBackendTree, stageBundles } from '../../desktop-app/scripts/prepare-backend.mjs';

function makeCheckout() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-staging-'));
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, 'public'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'default', 'scaffold'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs', 'zh-CN'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs', 'zh-TW'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs', 'guide'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs', 'public'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs', '.vitepress', 'cache'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs', 'superpowers'), { recursive: true });
    for (const entry of ['server.js', 'webpack.config.js', 'package.json', 'plugins.js']) {
        fs.writeFileSync(path.join(repo, entry), '');
    }
    fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
    for (const entry of ['src', 'node_modules']) {
        fs.mkdirSync(path.join(repo, entry), { recursive: true });
    }
    fs.writeFileSync(path.join(repo, 'public', 'index.html'), '<!doctype html>');
    fs.writeFileSync(path.join(repo, 'public', 'settings.json'), '{"local":true}');
    fs.writeFileSync(path.join(repo, 'default', 'config.yaml'), 'port: 8000\n');
    fs.writeFileSync(path.join(repo, 'default', 'scaffold', 'local.md'), '# local\n');
    fs.writeFileSync(path.join(repo, 'plugins', 'package.json'), '{}');
    fs.writeFileSync(path.join(repo, 'plugins', 'local.js'), 'export default {};\n');
    fs.writeFileSync(path.join(repo, 'docs', 'changelog.md'), '# Changelog\n');
    fs.writeFileSync(path.join(repo, 'docs', 'zh-CN', 'changelog.md'), '# Changelog\n');
    fs.writeFileSync(path.join(repo, 'docs', 'zh-TW', 'changelog.md'), '# Changelog\n');
    fs.writeFileSync(path.join(repo, 'docs', 'guide', 'getting-started.md'), '# Guide\n');
    fs.writeFileSync(path.join(repo, 'docs', 'public', 'shot.png'), 'png');
    fs.writeFileSync(path.join(repo, 'docs', '.vitepress', 'config.ts'), 'export default {};\n');
    fs.writeFileSync(path.join(repo, 'docs', '.vitepress', 'cache', 'temp.md'), '# temp\n');
    fs.writeFileSync(path.join(repo, 'docs', 'superpowers', 'draft.md'), '# draft\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), [
        'public/settings.json',
        '/plugins/*',
        '!/plugins/package.json',
        '/default/scaffold/*',
        '',
    ].join('\n'));
    return { root, repo, staging: path.join(root, 'staging') };
}

describe('desktop backend staging', () => {
    test('ships tracked trees while excluding gitignored runtime state and top-level non-runtime directories', () => {
        const { root, repo, staging } = makeCheckout();
        try {
            fs.mkdirSync(path.join(repo, 'node_modules', 'fakepkg', 'data'), { recursive: true });
            fs.writeFileSync(path.join(repo, 'node_modules', 'fakepkg', 'data', 'x.js'), 'module.exports = 1;');
            execFileSync('git', ['init', '-q'], { cwd: repo });
            execFileSync('git', ['add', 'public/index.html', 'default/config.yaml', 'plugins/package.json', '.gitignore'], { cwd: repo });

            copyBackendTree({ repoRoot: repo, staging });

            expect(fs.existsSync(path.join(staging, 'public', 'index.html'))).toBe(true);
            expect(fs.existsSync(path.join(staging, 'public', 'settings.json'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'default', 'config.yaml'))).toBe(true);
            expect(fs.existsSync(path.join(staging, 'default', 'scaffold', 'local.md'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'plugins', 'package.json'))).toBe(true);
            expect(fs.existsSync(path.join(staging, 'plugins', 'local.js'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'docs', 'changelog.md'))).toBe(true);
            expect(fs.existsSync(path.join(staging, 'docs', 'zh-CN', 'changelog.md'))).toBe(true);
            expect(fs.existsSync(path.join(staging, 'docs', 'zh-TW', 'changelog.md'))).toBe(true);
            expect(fs.existsSync(path.join(staging, 'docs', 'guide', 'getting-started.md'))).toBe(true);
            expect(fs.existsSync(path.join(staging, 'docs', 'public', 'shot.png'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'docs', '.vitepress', 'config.ts'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'docs', '.vitepress', 'cache', 'temp.md'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'docs', 'superpowers', 'draft.md'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'node_modules', 'fakepkg', 'data', 'x.js'))).toBe(true);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('omits dev-only packages and non-runtime files from node_modules while preserving runtime code and licenses', () => {
        const { root, repo, staging } = makeCheckout();
        try {
            fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({
                lockfileVersion: 3,
                packages: {
                    '': { name: 'luker' },
                    'node_modules/prod-pkg': { version: '1.0.0' },
                    'node_modules/dev-only-pkg': { version: '1.0.0', dev: true },
                },
            }));

            fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), { recursive: true });
            fs.writeFileSync(path.join(repo, 'node_modules', '.bin', 'eslint'), '#!/bin/sh\n');
            fs.writeFileSync(path.join(repo, 'node_modules', '.package-lock.json'), '{}');

            fs.mkdirSync(path.join(repo, 'node_modules', 'dev-only-pkg'), { recursive: true });
            fs.writeFileSync(path.join(repo, 'node_modules', 'dev-only-pkg', 'index.js'), 'module.exports = 1;');

            fs.mkdirSync(path.join(repo, 'node_modules', 'prod-pkg', 'tests'), { recursive: true });
            fs.mkdirSync(path.join(repo, 'node_modules', 'prod-pkg', 'build', 'Release'), { recursive: true });
            fs.writeFileSync(path.join(repo, 'node_modules', 'prod-pkg', 'index.js'), 'module.exports = 2;');
            fs.writeFileSync(path.join(repo, 'node_modules', 'prod-pkg', 'index.d.ts'), 'export {};\n');
            fs.writeFileSync(path.join(repo, 'node_modules', 'prod-pkg', 'index.js.map'), '{}');
            fs.writeFileSync(path.join(repo, 'node_modules', 'prod-pkg', 'README.md'), '# docs\n');
            fs.writeFileSync(path.join(repo, 'node_modules', 'prod-pkg', 'LICENSE'), 'MIT\n');
            fs.writeFileSync(path.join(repo, 'node_modules', 'prod-pkg', 'tests', 'unit.js'), '');
            fs.writeFileSync(path.join(repo, 'node_modules', 'prod-pkg', 'build', 'Release', 'addon.node'), 'bin');

            execFileSync('git', ['init', '-q'], { cwd: repo });
            execFileSync('git', ['add', 'public/index.html', '.gitignore'], { cwd: repo });

            copyBackendTree({ repoRoot: repo, staging });

            expect(fs.existsSync(path.join(staging, 'node_modules', '.bin'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'node_modules', '.package-lock.json'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'node_modules', 'dev-only-pkg'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'node_modules', 'prod-pkg', 'index.js'))).toBe(true);
            expect(fs.existsSync(path.join(staging, 'node_modules', 'prod-pkg', 'LICENSE'))).toBe(true);
            expect(fs.existsSync(path.join(staging, 'node_modules', 'prod-pkg', 'build', 'Release', 'addon.node'))).toBe(true);
            expect(fs.existsSync(path.join(staging, 'node_modules', 'prod-pkg', 'index.d.ts'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'node_modules', 'prod-pkg', 'index.js.map'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'node_modules', 'prod-pkg', 'README.md'))).toBe(false);
            expect(fs.existsSync(path.join(staging, 'node_modules', 'prod-pkg', 'tests'))).toBe(false);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('fails fast when git cannot determine the shippable public tree', () => {
        const { root, repo, staging } = makeCheckout();
        try {
            expect(() => copyBackendTree({ repoRoot: repo, staging })).toThrow(/public\//);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('embeds explicit or local native addon, strips host optional native packages, and parses CLI flags', () => {
        expect(parseDesktopBuildArgs(['mac', '--arch', 'arm64', '--native-addon', '/tmp/a.node'])).toEqual({
            platform: 'mac',
            arch: 'arm64',
            nativeAddonPath: '/tmp/a.node',
        });

        const { root, repo, staging } = makeCheckout();
        try {
            const explicitAddon = path.join(root, 'prebuilt-luker_native.node');
            fs.writeFileSync(explicitAddon, 'explicit-native-bytes');
            fs.mkdirSync(path.join(repo, 'native-core', 'build'), { recursive: true });
            fs.writeFileSync(path.join(repo, 'native-core', 'build', 'luker_native.node'), 'local-build-bytes');
            fs.mkdirSync(path.join(repo, 'node_modules', '@funnycups', 'luker-native-darwin-arm64'), { recursive: true });
            fs.writeFileSync(
                path.join(repo, 'node_modules', '@funnycups', 'luker-native-darwin-arm64', 'luker_native.node'),
                'host-addon',
            );
            execFileSync('git', ['init', '-q'], { cwd: repo });
            execFileSync('git', ['add', 'public/index.html', '.gitignore'], { cwd: repo });

            // Explicit nativeAddonPath takes precedence over local build
            copyBackendTree({ repoRoot: repo, staging, nativeAddonPath: explicitAddon });
            expect(fs.readFileSync(path.join(staging, 'native-core', 'build', 'luker_native.node'), 'utf8')).toBe('explicit-native-bytes');
            expect(fs.existsSync(path.join(staging, 'node_modules', '@funnycups', 'luker-native-darwin-arm64'))).toBe(false);

            // Without explicit nativeAddonPath, local native-core/build/luker_native.node is staged automatically
            copyBackendTree({ repoRoot: repo, staging, env: {} });
            expect(fs.readFileSync(path.join(staging, 'native-core', 'build', 'luker_native.node'), 'utf8')).toBe('local-build-bytes');

            expect(() => copyBackendTree({
                repoRoot: repo,
                staging,
                nativeAddonPath: path.join(root, 'missing.node'),
            })).toThrow(/desktop native addon missing/);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('stageBundles copies validated webpack output into staging/_prebuilt-bundles', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-desktop-bundles-'));
        const repoRoot = path.join(root, 'repo');
        const bundleDir = path.join(root, 'staging', '_prebuilt-bundles');
        const prebuiltDir = path.join(repoRoot, 'dist', '_prebuilt-bundles');
        try {
            fs.mkdirSync(prebuiltDir, { recursive: true });
            expect(() => stageBundles({ repoRoot, bundleDir })).toThrow(/asset-manifest\.json/);

            const legacyFiles = ['lib.core.bundle.js', 'lib.optional.bundle.js', 'codemirror.bundle.js'];
            const hashedFiles = [
                'app.core.555555555555.js',
                'app.init.444444444444.js',
                'codemirror.333333333333.js',
                'ext.demo.777777777777.js',
                'favicon-theme.666666666666.js',
                'lib.core.111111111111.js',
                'lib.optional.222222222222.js',
            ];
            for (const f of [...legacyFiles, ...hashedFiles]) {
                fs.writeFileSync(path.join(prebuiltDir, f), `// ${f}\n`);
            }
            fs.writeFileSync(path.join(prebuiltDir, 'asset-manifest.json'), JSON.stringify({
                schemaVersion: 1,
                staticTreeHash: '0123456789ab',
                bundles: {
                    libCore: '/_assets/lib.core.111111111111.js',
                    libOptional: '/_assets/lib.optional.222222222222.js',
                    codemirror: '/_assets/codemirror.333333333333.js',
                    appInit: '/_assets/app.init.444444444444.js',
                    appCore: '/_assets/app.core.555555555555.js',
                    faviconTheme: '/_assets/favicon-theme.666666666666.js',
                    extensions: { demo: '/_assets/ext.demo.777777777777.js' },
                },
                facades: {},
                files: hashedFiles,
            }));

            stageBundles({ repoRoot, bundleDir });
            expect(fs.readdirSync(bundleDir).sort()).toEqual([
                'asset-manifest.json',
                ...legacyFiles,
                ...hashedFiles,
            ].sort());
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('graceful-fs preload queues concurrent fs.open calls past EMFILE limits', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-emfile-preload-'));
        try {
            const fileCount = 220;
            for (let i = 0; i < fileCount; i++) {
                fs.writeFileSync(path.join(dir, `f-${i}.cjs`), `module.exports = ${i};\n`);
            }

            const probe = [
                'const fs = require("node:fs");',
                'const path = require("node:path");',
                'const util = require("node:util");',
                'const openAsync = util.promisify(fs.open);',
                'const closeAsync = util.promisify(fs.close);',
                'const dir = process.argv[1];',
                '(async () => {',
                '  const entries = fs.readdirSync(dir);',
                '  await Promise.all(entries.map(async (name) => {',
                '    const fd = await openAsync(path.join(dir, name), "r");',
                '    await closeAsync(fd);',
                '  }));',
                '  console.log("OPENED:" + entries.length);',
                '})().catch((err) => {',
                '  console.error(err.code || err.message);',
                '  process.exit(1);',
                '});',
            ].join('\n');

            if (process.platform === 'win32') {
                const withPreload = spawnSync(
                    process.execPath,
                    ['--require', GRACEFUL_FS_PRELOAD, '-e', probe, dir],
                    { encoding: 'utf8' },
                );
                expect(withPreload.status).toBe(0);
                expect(withPreload.stdout.trim()).toBe(`OPENED:${fileCount}`);
                return;
            }

            const withoutPreload = spawnSync(
                'bash',
                ['-c', 'ulimit -Sn 128 && ulimit -Hn 128 && "$1" -e "$2" "$3"', '_', process.execPath, probe, dir],
                { encoding: 'utf8' },
            );
            expect(withoutPreload.status).not.toBe(0);
            expect(withoutPreload.stderr).toContain('EMFILE');

            const withPreload = spawnSync(
                'bash',
                ['-c', 'ulimit -Sn 128 && ulimit -Hn 128 && "$1" --require "$2" -e "$3" "$4"', '_', process.execPath, GRACEFUL_FS_PRELOAD, probe, dir],
                { encoding: 'utf8' },
            );
            expect(withPreload.status).toBe(0);
            expect(withPreload.stdout.trim()).toBe(`OPENED:${fileCount}`);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
