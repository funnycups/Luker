import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildElectronBuilderArgs, GRACEFUL_FS_PRELOAD } from '../../desktop-app/scripts/build-desktop.mjs';
import { copyBackendTree, stageBundles } from '../../desktop-app/scripts/prepare-backend.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DESKTOP_PACKAGE = path.join(REPO_ROOT, 'desktop-app', 'package.json');
const DESKTOP_DIR = path.join(REPO_ROOT, 'desktop-app');
const ICON = path.join(DESKTOP_DIR, 'build', 'icon.png');

function readBuild() {
    return JSON.parse(fs.readFileSync(DESKTOP_PACKAGE, 'utf8')).build;
}

// electron-builder accepts a target list whose entries are either a bare
// platform target name or an object carrying the name in `target`. Flatten
// both shapes so the assertions below don't care which one the config uses.
function targetNames(targets) {
    return (targets ?? []).map(entry => (typeof entry === 'string' ? entry : entry?.target)).filter(Boolean);
}

// The icon is fed to the packager, which needs a square 512x512 source image.
// Read the IHDR block directly — a PNG's width and height are the two
// big-endian uint32s at offsets 16 and 20.
function pngSize(file) {
    const header = fs.readFileSync(file).subarray(0, 24);
    return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
}

test('the artifact name carries the version, platform and architecture', () => {
    expect(readBuild().artifactName).toBe('Luker-${version}-${os}-${arch}.${ext}');
});

test('the bundle identifies itself as Luker', () => {
    const build = readBuild();
    expect(build.appId).toBe('com.luker.desktop');
    expect(build.productName).toBe('Luker');
});

test('both platforms ship an installer and a zip', () => {
    const build = readBuild();
    expect(targetNames(build.mac?.target)).toEqual(expect.arrayContaining(['dmg', 'zip']));
    expect(targetNames(build.win?.target)).toEqual(expect.arrayContaining(['nsis', 'zip']));
});

test('the Windows NSIS installer allows choosing the installation directory without deleting app data on uninstall', () => {
    const nsis = readBuild().nsis;
    expect(nsis).toEqual(expect.objectContaining({
        oneClick: false,
        perMachine: false,
        allowToChangeInstallationDirectory: true,
        allowElevation: true,
        deleteAppDataOnUninstall: false,
    }));
});

test('the mac build is ad-hoc signed', () => {
    expect(readBuild().mac?.identity).toBe('-');
});

test('the backend tree is shipped as an extra resource', () => {
    const extraResources = readBuild().extraResources ?? [];
    expect(extraResources.some(entry => entry?.to === 'luker')).toBe(true);
});

test('the packaged icon is 512x512 and both light and dark tray icons are packaged', () => {
    expect(pngSize(ICON)).toEqual({ width: 512, height: 512 });

    const files = readBuild().files ?? [];
    for (const trayFile of ['tray-icon.png', 'tray-icon-dark.png']) {
        expect(files).toContain(trayFile);
        expect(pngSize(path.join(DESKTOP_DIR, trayFile))).toEqual({ width: 64, height: 64 });
    }
    expect(files).toEqual(expect.arrayContaining(['first-run.html', 'first-run-preload.js', 'context-menu.js']));
});

// A checkout that satisfies the staging entry list, holding one shippable file
// under each git-derived entry and one that .gitignore marks as local runtime
// state. A real server run leaves the latter behind, so it is what a leaked
// staging pass would pick up.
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

test('staging ships the tracked trees and none of the gitignored state in them', () => {
    const { root, repo, staging } = makeCheckout();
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
    fs.rmSync(root, { recursive: true, force: true });
});

test('.dockerignore whitelists shippable docs markdown after *.md and excludes non-runtime docs dirs', () => {
    const lines = fs.readFileSync(path.join(REPO_ROOT, '.dockerignore'), 'utf8')
        .split(/\r?\n/)
        .map(line => line.trim());
    const wildcardIdx = lines.indexOf('*.md');
    expect(wildcardIdx).toBeGreaterThan(-1);
    const topMdIdx = lines.indexOf('!/docs/*.md');
    const nestedMdIdx = lines.indexOf('!/docs/**/*.md');
    expect(topMdIdx).toBeGreaterThan(wildcardIdx);
    expect(nestedMdIdx).toBeGreaterThan(wildcardIdx);
    const lastAllowIdx = Math.max(topMdIdx, nestedMdIdx);
    for (const excluded of ['/docs/public', '/docs/.vitepress', '/docs/node_modules', '/docs/dist', '/docs/cache', '/docs/superpowers']) {
        expect(lines.indexOf(excluded)).toBeGreaterThan(lastAllowIdx);
    }
});

test('staging keeps a nested directory whose name is excluded at the top level', () => {
    const { root, repo, staging } = makeCheckout();
    fs.mkdirSync(path.join(repo, 'node_modules', 'fakepkg', 'data'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'fakepkg', 'data', 'x.js'), 'module.exports = 1;');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['add', 'public/index.html', '.gitignore'], { cwd: repo });

    copyBackendTree({ repoRoot: repo, staging });

    expect(fs.existsSync(path.join(staging, 'node_modules', 'fakepkg', 'data', 'x.js'))).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
});

test('staging omits dev-only packages and non-runtime files from node_modules while preserving runtime code and licenses', () => {
    const { root, repo, staging } = makeCheckout();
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
    fs.rmSync(root, { recursive: true, force: true });
});

test('staging fails instead of shipping everything when it cannot list public', () => {
    // Same checkout, never initialised as a repository: the shippable set is
    // undeterminable, so the build has to stop rather than fall back to a
    // whole-directory copy.
    const { root, repo, staging } = makeCheckout();

    expect(() => copyBackendTree({ repoRoot: repo, staging })).toThrow(/public\//);
    fs.rmSync(root, { recursive: true, force: true });
});

function writeValidBundleOutput(bundleDir, extraFiles = {}) {
    fs.mkdirSync(bundleDir, { recursive: true });
    const legacyFiles = ['lib.core.bundle.js', 'lib.optional.bundle.js', 'codemirror.bundle.js'];
    const hashedFiles = {
        libCore: 'lib.core.111111111111.js',
        libOptional: 'lib.optional.222222222222.js',
        codemirror: 'codemirror.333333333333.js',
        appInit: 'app.init.444444444444.js',
        appCore: 'app.core.555555555555.js',
        faviconTheme: 'favicon-theme.666666666666.js',
        extDemo: 'ext.demo.777777777777.js',
        ...extraFiles,
    };
    const fileNames = [...new Set(Object.values(hashedFiles))].sort();
    const manifest = {
        schemaVersion: 1,
        staticTreeHash: '0123456789ab',
        bundles: {
            libCore: `/_assets/${hashedFiles.libCore}`,
            libOptional: `/_assets/${hashedFiles.libOptional}`,
            codemirror: `/_assets/${hashedFiles.codemirror}`,
            appInit: `/_assets/${hashedFiles.appInit}`,
            appCore: `/_assets/${hashedFiles.appCore}`,
            faviconTheme: `/_assets/${hashedFiles.faviconTheme}`,
            extensions: {
                demo: `/_assets/${hashedFiles.extDemo}`,
            },
        },
        facades: {},
        files: fileNames,
    };
    for (const fileName of [...legacyFiles, ...fileNames]) {
        fs.writeFileSync(path.join(bundleDir, fileName), `// ${fileName}\n`);
    }
    fs.writeFileSync(path.join(bundleDir, 'asset-manifest.json'), JSON.stringify(manifest, null, 2));
    return { manifest, fileNames, legacyFiles };
}

test('stageBundles requires asset-manifest.json and all manifest files and copies the full output directory', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-desktop-bundles-'));
    const repoRoot = path.join(root, 'repo');
    const bundleDir = path.join(root, 'staging', '_prebuilt-bundles');
    const webpackOutput = path.join(repoRoot, 'dist', '_webpack', 'deadbeef', 'output');
    try {
        fs.mkdirSync(webpackOutput, { recursive: true });
        for (const legacy of ['lib.core.bundle.js', 'lib.optional.bundle.js', 'codemirror.bundle.js']) {
            fs.writeFileSync(path.join(webpackOutput, legacy), `// ${legacy}\n`);
        }

        expect(() => stageBundles({ repoRoot, bundleDir })).toThrow(/asset-manifest\.json/);

        const { fileNames, legacyFiles } = writeValidBundleOutput(webpackOutput, { lazyChunk: 'lazy.view.888888888888.js' });
        fs.unlinkSync(path.join(webpackOutput, 'lazy.view.888888888888.js'));
        expect(() => stageBundles({ repoRoot, bundleDir })).toThrow(/lazy\.view\.888888888888\.js/);

        writeValidBundleOutput(webpackOutput, { lazyChunk: 'lazy.view.888888888888.js' });
        fs.mkdirSync(bundleDir, { recursive: true });
        fs.writeFileSync(path.join(bundleDir, 'stale.000000000000.js'), '// stale\n');

        stageBundles({ repoRoot, bundleDir });
        expect(fs.readdirSync(bundleDir).sort()).toEqual([
            'asset-manifest.json',
            ...legacyFiles,
            ...fileNames,
        ].sort());
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('stageBundles selects the newest valid cache dir by asset-manifest.json mtimeMs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-desktop-bundles-mtime-'));
    const repoRoot = path.join(root, 'repo');
    const bundleDir = path.join(root, 'staging', '_prebuilt-bundles');
    const earlierOutput = path.join(repoRoot, 'dist', '_webpack', '0000aaaa', 'output');
    const laterOutput = path.join(repoRoot, 'dist', '_webpack', 'ffffbbbb', 'output');
    try {
        writeValidBundleOutput(earlierOutput, { marker: 'lazy.older.111111111111.js' });
        writeValidBundleOutput(laterOutput, { marker: 'lazy.newer.222222222222.js' });
        const olderTime = new Date('2026-01-01T00:00:00.000Z');
        const newerTime = new Date('2026-01-02T00:00:00.000Z');
        fs.utimesSync(path.join(earlierOutput, 'asset-manifest.json'), olderTime, olderTime);
        fs.utimesSync(path.join(laterOutput, 'asset-manifest.json'), newerTime, newerTime);

        stageBundles({ repoRoot, bundleDir });
        expect(fs.existsSync(path.join(bundleDir, 'lazy.newer.222222222222.js'))).toBe(true);
        expect(fs.existsSync(path.join(bundleDir, 'lazy.older.111111111111.js'))).toBe(false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('stageBundles prefers validated dist/_prebuilt-bundles over dist/_webpack and rejects invalid dist/_prebuilt-bundles', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-desktop-prebuilt-pref-'));
    const repoRoot = path.join(root, 'repo');
    const bundleDir = path.join(root, 'staging', '_prebuilt-bundles');
    const webpackOutput = path.join(repoRoot, 'dist', '_webpack', 'ffffbbbb', 'output');
    const prebuiltDir = path.join(repoRoot, 'dist', '_prebuilt-bundles');
    try {
        writeValidBundleOutput(webpackOutput, { marker: 'lazy.webpack.222222222222.js' });
        writeValidBundleOutput(prebuiltDir, { marker: 'lazy.prebuilt.111111111111.js' });
        const olderTime = new Date('2026-01-01T00:00:00.000Z');
        const newerTime = new Date('2026-01-05T00:00:00.000Z');
        fs.utimesSync(path.join(prebuiltDir, 'asset-manifest.json'), olderTime, olderTime);
        fs.utimesSync(path.join(webpackOutput, 'asset-manifest.json'), newerTime, newerTime);

        stageBundles({ repoRoot, bundleDir });
        expect(fs.existsSync(path.join(bundleDir, 'lazy.prebuilt.111111111111.js'))).toBe(true);
        expect(fs.existsSync(path.join(bundleDir, 'lazy.webpack.222222222222.js'))).toBe(false);

        fs.unlinkSync(path.join(prebuiltDir, 'lazy.prebuilt.111111111111.js'));
        expect(() => stageBundles({ repoRoot, bundleDir })).toThrow(/lazy\.prebuilt\.111111111111\.js/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('buildElectronBuilderArgs preloads graceful-fs before invoking electron-builder CLI', () => {
    const cliPath = '/tmp/fake/electron-builder/cli.js';
    const args = buildElectronBuilderArgs({
        platform: 'mac',
        version: '2.11.0-beta.1',
        cliPath,
    });
    expect(args).toEqual([
        '--require',
        GRACEFUL_FS_PRELOAD,
        cliPath,
        '--mac',
        '--publish',
        'never',
        '-c.extraMetadata.version=2.11.0-beta.1',
    ]);
    expect(fs.existsSync(GRACEFUL_FS_PRELOAD)).toBe(true);
});

test('graceful-fs preload queues unbounded concurrent fs.open calls past EMFILE', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-emfile-preload-'));
    try {
        const fileCount = 220;
        for (let i = 0; i < fileCount; i++) {
            fs.writeFileSync(path.join(dir, `f-${i}.cjs`), `module.exports = ${i};\n`);
        }

        // Mirrors @electron/osx-sign -> isbinaryfile: captures promisified fs.open
        // at module load and fans out Promise.all across every file simultaneously.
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

        const outcome = process.platform === 'win32'
            ? {
                rawHitEmfile: true,
                withPreload: spawnSync(
                    process.execPath,
                    ['--require', GRACEFUL_FS_PRELOAD, '-e', probe, dir],
                    { encoding: 'utf8' },
                ),
            }
            : (() => {
                // Pin soft then hard NOFILE below fileCount so Node cannot raise its
                // own soft limit and raw Promise.all(open) reliably hits EMFILE.
                const withoutPreload = spawnSync(
                    'bash',
                    ['-c', 'ulimit -Sn 128 && ulimit -Hn 128 && "$1" -e "$2" "$3"', '_', process.execPath, probe, dir],
                    { encoding: 'utf8' },
                );
                const withPreload = spawnSync(
                    'bash',
                    ['-c', 'ulimit -Sn 128 && ulimit -Hn 128 && "$1" --require "$2" -e "$3" "$4"', '_', process.execPath, GRACEFUL_FS_PRELOAD, probe, dir],
                    { encoding: 'utf8' },
                );
                return {
                    rawHitEmfile: withoutPreload.status !== 0 && withoutPreload.stderr.includes('EMFILE'),
                    withPreload,
                };
            })();

        expect(outcome.rawHitEmfile).toBe(true);
        expect(outcome.withPreload.status).toBe(0);
        expect(outcome.withPreload.stdout.trim()).toBe(`OPENED:${fileCount}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
