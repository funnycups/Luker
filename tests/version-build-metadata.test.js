import { afterEach, describe, expect, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { copyBackendTree } from '../desktop-app/scripts/prepare-backend.mjs';
import { stageMobileRuntime } from '../scripts/stage-mobile-runtime.mjs';
import { getVersion, resolveBuildMetadata, resolveEnvGitMetadata } from '../src/util.js';
import {
    formatCompactVersion,
    formatLukerDisplayVersion,
    parseNpmDevVersion,
} from '../public/scripts/util/version-display.js';

const tempDirs = [];

function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function createMinimalStageRepo(repoRoot, { version = '2.9.0' } = {}) {
    fs.writeFileSync(path.join(repoRoot, 'server.js'), 'console.log("server");\n');
    fs.writeFileSync(path.join(repoRoot, 'webpack.config.js'), 'export default {};\n');
    fs.writeFileSync(path.join(repoRoot, 'plugins.js'), 'export default {};\n');
    fs.writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ name: '@funnycups/luker', version }));
    fs.writeFileSync(path.join(repoRoot, 'package-lock.json'), JSON.stringify({ name: '@funnycups/luker', lockfileVersion: 3, packages: {} }));

    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'src', 'index.js'), 'export const ok = true;\n');

    fs.mkdirSync(path.join(repoRoot, 'default'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'default', 'config.yaml'), 'port: 8000\n');

    fs.mkdirSync(path.join(repoRoot, 'public', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'public', 'scripts', 'app.js'), 'console.log("app");\n');

    fs.mkdirSync(path.join(repoRoot, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'plugins', 'package.json'), '{}');

    fs.mkdirSync(path.join(repoRoot, 'docs', 'zh-CN'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'docs', 'zh-TW'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'docs', 'changelog.md'), '# Changelog\n');
    fs.writeFileSync(path.join(repoRoot, 'docs', 'zh-CN', 'changelog.md'), '# Changelog\n');
    fs.writeFileSync(path.join(repoRoot, 'docs', 'zh-TW', 'changelog.md'), '# Changelog\n');

    const distDir = path.join(repoRoot, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    const legacyFiles = ['lib.core.bundle.js', 'lib.optional.bundle.js', 'codemirror.bundle.js'];
    const hashedFiles = {
        libCore: 'lib.core.111111111111.js',
        libOptional: 'lib.optional.222222222222.js',
        codemirror: 'codemirror.333333333333.js',
        appInit: 'app.init.444444444444.js',
        appCore: 'app.core.555555555555.js',
        faviconTheme: 'favicon-theme.666666666666.js',
    };
    const fileNames = Object.values(hashedFiles).sort();
    for (const fileName of [...legacyFiles, ...fileNames]) {
        fs.writeFileSync(path.join(distDir, fileName), `// ${fileName}\n`);
    }
    fs.writeFileSync(path.join(distDir, 'asset-manifest.json'), JSON.stringify({
        schemaVersion: 1,
        staticTreeHash: '0123456789ab',
        bundles: {
            libCore: `/_assets/${hashedFiles.libCore}`,
            libOptional: `/_assets/${hashedFiles.libOptional}`,
            codemirror: `/_assets/${hashedFiles.codemirror}`,
            appInit: `/_assets/${hashedFiles.appInit}`,
            appCore: `/_assets/${hashedFiles.appCore}`,
            faviconTheme: `/_assets/${hashedFiles.faviconTheme}`,
            extensions: {},
        },
        facades: {},
        files: fileNames,
    }, null, 2));

    fs.mkdirSync(path.join(repoRoot, 'node_modules'), { recursive: true });
}

function fakeGitLsFiles(_cmd, args) {
    const target = args[args.length - 1];
    if (target === 'public') return 'public/scripts/app.js\0';
    if (target === 'default') return 'default/config.yaml\0';
    if (target === 'plugins') return 'plugins/package.json\0';
    if (target === 'docs') return 'docs/changelog.md\0docs/zh-CN/changelog.md\0docs/zh-TW/changelog.md\0';
    return '';
}

afterEach(() => {
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe('build commit metadata and extended version identity', () => {
    test('resolveBuildMetadata reads .luker-build-meta.json, normalizes 40-char SHA, and falls back to nulls', () => {
        const emptyDir = makeTempDir('luker-build-meta-empty-');
        expect(resolveBuildMetadata(emptyDir)).toEqual({
            gitRevision: null,
            gitBranch: null,
        });

        const metaDir = makeTempDir('luker-build-meta-valid-');
        const fullSha = 'c609d9312abcdef0123456789abcdef012345678';
        fs.writeFileSync(path.join(metaDir, '.luker-build-meta.json'), JSON.stringify({
            gitRevision: `  ${fullSha}  `,
            gitBranch: ' release ',
        }));
        expect(resolveBuildMetadata(metaDir)).toEqual({
            gitRevision: 'c609d9312',
            gitBranch: 'release',
        });

        const invalidDir = makeTempDir('luker-build-meta-invalid-');
        fs.writeFileSync(path.join(invalidDir, '.luker-build-meta.json'), '{not-json');
        expect(resolveBuildMetadata(invalidDir)).toEqual({
            gitRevision: null,
            gitBranch: null,
        });
    });

    test('stageMobileRuntime writes deterministic .luker-build-meta.json honoring env vars without timestamps', () => {
        const repoRoot = makeTempDir('luker-mobile-meta-repo-');
        const outputDirA = makeTempDir('luker-mobile-meta-out-a-');
        const outputDirB = makeTempDir('luker-mobile-meta-out-b-');
        createMinimalStageRepo(repoRoot);

        const fullSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
        const env = {
            GITHUB_SHA: fullSha,
            GITHUB_REF_NAME: 'release',
        };

        stageMobileRuntime({
            repoRoot,
            outputDir: outputDirA,
            execFileSyncImpl: fakeGitLsFiles,
            env,
        });

        const metaPathA = path.join(outputDirA, '.luker-build-meta.json');
        expect(fs.existsSync(metaPathA)).toBe(true);
        const parsedA = JSON.parse(fs.readFileSync(metaPathA, 'utf8'));
        expect(Object.keys(parsedA).sort()).toEqual(['gitBranch', 'gitRevision']);
        expect(parsedA).toEqual({
            gitRevision: 'a1b2c3d4e',
            gitBranch: 'release',
        });

        // LUKER_* overrides GITHUB_*
        stageMobileRuntime({
            repoRoot,
            outputDir: outputDirB,
            execFileSyncImpl: fakeGitLsFiles,
            env: {
                ...env,
                LUKER_GIT_REVISION: '1234567890abcdef1234567890abcdef12345678',
                LUKER_GIT_BRANCH: 'dev',
            },
        });
        const parsedB = JSON.parse(fs.readFileSync(path.join(outputDirB, '.luker-build-meta.json'), 'utf8'));
        expect(parsedB).toEqual({
            gitRevision: '123456789',
            gitBranch: 'dev',
        });
    });

    test('copyBackendTree writes deterministic .luker-build-meta.json honoring env vars without timestamps', () => {
        const repoRoot = makeTempDir('luker-desktop-meta-repo-');
        const stagingDir = makeTempDir('luker-desktop-meta-stage-');
        createMinimalStageRepo(repoRoot);
        execFileSync('git', ['init', '-q'], { cwd: repoRoot });
        execFileSync('git', ['add', 'public/scripts/app.js', 'default/config.yaml', 'plugins/package.json', 'docs/changelog.md', 'docs/zh-CN/changelog.md', 'docs/zh-TW/changelog.md'], { cwd: repoRoot });

        copyBackendTree({
            repoRoot,
            staging: stagingDir,
            env: {
                GITHUB_SHA: 'f0e1d2c3b4a5968778695a4b3c2d1e0f12345678',
                GITHUB_REF_NAME: 'v2.9.0',
            },
        });

        const metaPath = path.join(stagingDir, '.luker-build-meta.json');
        expect(fs.existsSync(metaPath)).toBe(true);
        const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        expect(Object.keys(parsed).sort()).toEqual(['gitBranch', 'gitRevision']);
        expect(parsed).toEqual({
            gitRevision: 'f0e1d2c3b',
            gitBranch: 'v2.9.0',
        });
    });

    test('getVersion() on the repo returns extended git identity fields and deploymentKind git', async () => {
        const version = await getVersion();

        expect(version.isGitRepo).toBe(true);
        expect(version.gitTag === null || typeof version.gitTag === 'string').toBe(true);
        expect(typeof version.defaultBranch).toBe('string');
        expect(typeof version.gitManageable).toBe('boolean');
        expect(version.deploymentKind).toBe('git');
    });

    test('getVersion() resolves gitTag, defaultBranch, gitManageable, packaged fallback, and npm @dev fallback', async () => {
        // 1. Git repo on detached HEAD pointing at SemVer tags (selects highest SemVer tag)
        const gitDir = makeTempDir('luker-git-identity-');
        fs.writeFileSync(path.join(gitDir, 'package.json'), JSON.stringify({ name: '@funnycups/luker', version: '2.9.0' }));
        execFileSync('git', ['init', '-q', '-b', 'release'], { cwd: gitDir });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitDir });
        execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: gitDir });
        execFileSync('git', ['add', 'package.json'], { cwd: gitDir });
        execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: gitDir });
        execFileSync('git', ['tag', 'v2.9.0-rc.1'], { cwd: gitDir });
        execFileSync('git', ['tag', 'v2.9.0'], { cwd: gitDir });
        execFileSync('git', ['tag', 'not-a-semver-tag'], { cwd: gitDir });

        const onReleaseBranch = await getVersion({ baseDir: gitDir, env: {}, isDockerRuntime: false });
        expect(onReleaseBranch).toMatchObject({
            isGitRepo: true,
            gitBranch: 'release',
            gitTag: 'v2.9.0',
            defaultBranch: 'release',
            gitManageable: true,
            deploymentKind: 'git',
        });

        execFileSync('git', ['checkout', '-q', '--detach', 'HEAD'], { cwd: gitDir });
        const onDetachedTag = await getVersion({ baseDir: gitDir, env: {}, isDockerRuntime: false });
        expect(onDetachedTag).toMatchObject({
            isGitRepo: true,
            gitBranch: 'HEAD',
            gitTag: 'v2.9.0',
            defaultBranch: 'release',
            gitManageable: true,
            deploymentKind: 'git',
        });

        // Custom branch name (even when colliding with a remote name) and untagged detached HEAD are both gitManageable.
        execFileSync('git', ['remote', 'add', 'luker', 'https://github.com/funnycups/Luker.git'], { cwd: gitDir });
        execFileSync('git', ['checkout', '-q', '-b', 'luker'], { cwd: gitDir });
        fs.writeFileSync(path.join(gitDir, 'untagged.txt'), 'dev\n');
        execFileSync('git', ['add', 'untagged.txt'], { cwd: gitDir });
        execFileSync('git', ['commit', '-q', '-m', 'untagged commit'], { cwd: gitDir });
        const onCustomBranch = await getVersion({ baseDir: gitDir, env: {}, isDockerRuntime: false });
        expect(onCustomBranch).toMatchObject({
            isGitRepo: true,
            gitBranch: 'luker',
            gitTag: null,
            defaultBranch: 'release',
            gitManageable: true,
            deploymentKind: 'git',
        });

        execFileSync('git', ['checkout', '-q', '--detach', 'HEAD'], { cwd: gitDir });
        const onUntaggedDetached = await getVersion({ baseDir: gitDir, env: {}, isDockerRuntime: false });
        expect(onUntaggedDetached).toMatchObject({
            isGitRepo: true,
            gitBranch: 'HEAD',
            gitTag: null,
            defaultBranch: 'release',
            gitManageable: true,
            deploymentKind: 'git',
        });

        const dockerWithGit = await getVersion({ baseDir: gitDir, env: {}, isDockerRuntime: true });
        expect(dockerWithGit).toMatchObject({
            isDocker: true,
            isGitRepo: true,
            gitManageable: false,
            deploymentKind: 'docker',
        });

        // 2. Packaged build without .git using .luker-build-meta.json
        const packagedDir = makeTempDir('luker-packaged-meta-');
        fs.writeFileSync(path.join(packagedDir, 'package.json'), JSON.stringify({ name: '@funnycups/luker', version: '2.9.0' }));
        fs.writeFileSync(path.join(packagedDir, '.luker-build-meta.json'), JSON.stringify({
            gitRevision: 'c609d9312',
            gitBranch: 'release',
        }));
        const packaged = await getVersion({ baseDir: packagedDir, env: {}, isDockerRuntime: false });
        expect(packaged).toMatchObject({
            isGitRepo: false,
            gitRevision: 'c609d9312',
            gitBranch: 'release',
            gitTag: null,
            defaultBranch: null,
            gitManageable: false,
            isNpmPackage: false,
            deploymentKind: 'packaged',
        });

        // 3. npm @dev global install without .git or .luker-build-meta.json
        const npmRoot = makeTempDir('luker-npm-dev-');
        const npmPkgDir = path.join(npmRoot, 'lib', 'node_modules', '@funnycups', 'luker');
        fs.mkdirSync(npmPkgDir, { recursive: true });
        fs.writeFileSync(path.join(npmPkgDir, 'package.json'), JSON.stringify({
            name: '@funnycups/luker',
            version: '2.9.0-rc.6.dev.20261128.42.ga3bc0ea',
        }));
        const npmDev = await getVersion({ baseDir: npmPkgDir, env: {}, isDockerRuntime: false });
        expect(npmDev).toMatchObject({
            isGitRepo: false,
            isNpmPackage: true,
            gitRevision: 'a3bc0ea',
            gitBranch: 'dev',
            gitManageable: false,
            deploymentKind: 'npm',
        });

        // 4. Docker deploymentKind prefers baked .luker-build-meta.json over stale container env and falls back to env when absent
        const dockerVer = await getVersion({
            baseDir: packagedDir,
            env: {
                LUKER_GIT_REVISION: '0000000000000000000000000000000000000000',
                LUKER_GIT_BRANCH: 'stale-branch',
            },
            isDockerRuntime: true,
        });
        expect(dockerVer).toMatchObject({
            isDocker: true,
            isNpmPackage: false,
            gitRevision: 'c609d9312',
            gitBranch: 'release',
            deploymentKind: 'docker',
        });

        const dockerNoMetaDir = makeTempDir('luker-docker-no-meta-');
        fs.writeFileSync(path.join(dockerNoMetaDir, 'package.json'), JSON.stringify({ name: '@funnycups/luker', version: '2.9.0' }));
        const dockerEnvFallback = await getVersion({
            baseDir: dockerNoMetaDir,
            env: {
                LUKER_GIT_REVISION: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
                LUKER_GIT_BRANCH: 'release',
            },
            isDockerRuntime: true,
        });
        expect(dockerEnvFallback).toMatchObject({
            isDocker: true,
            gitRevision: 'a1b2c3d4e',
            gitBranch: 'release',
            deploymentKind: 'docker',
        });
    });

    test('formatLukerDisplayVersion formats detached HEAD with and without gitTag', () => {
        expect(formatLukerDisplayVersion('2.9.0', {
            gitBranch: 'HEAD',
            gitRevision: 'c609d9312',
            gitTag: 'v2.9.0',
        })).toBe('Luker 2.9.0 \'v2.9.0\' (c609d9312)');

        expect(formatLukerDisplayVersion('2.9.0', {
            gitBranch: 'HEAD',
            gitRevision: 'c609d9312',
            gitTag: null,
        })).toBe('Luker 2.9.0 (c609d9312)');
    });
});

describe('version info contract', () => {
    test('pkgVersion carries the compatibility version read from /version', async () => {
        const version = await getVersion();

        expect(version.pkgVersion).toBe(version.stCompatVersion);
        expect(version.pkgVersion).toMatch(/^\d+\.\d+\.\d+(?:[-+].*)?$/);
    });

    test('the fork version stays available as lukerVersion', async () => {
        const version = await getVersion();

        expect(version.lukerVersion).toMatch(/^\d+\.\d+\.\d+(?:[-+].*)?$/);
        expect(version.agent).toBe(`Luker:${version.lukerVersion}:Cohee#1207`);
        expect(version.compatAgent).toBe(`Luker:${version.stCompatVersion}:Cohee#1207`);
    });

    test('resolveEnvGitMetadata normalizes 40-char SHA to 9 chars and trims branch', () => {
        const fullSha = 'a8bd55a9e1234567890abcdef1234567890abcde';
        expect(resolveEnvGitMetadata({
            LUKER_GIT_REVISION: `  ${fullSha}  `,
            LUKER_GIT_BRANCH: ' release ',
        })).toEqual({
            gitRevision: 'a8bd55a9e',
            gitBranch: 'release',
        });
        expect(resolveEnvGitMetadata({
            LUKER_GIT_REVISION: 'a8bd55a9e',
            LUKER_GIT_BRANCH: '',
        })).toEqual({
            gitRevision: 'a8bd55a9e',
            gitBranch: null,
        });
        expect(resolveEnvGitMetadata({})).toEqual({
            gitRevision: null,
            gitBranch: null,
        });
    });
});

describe('version display formatting', () => {
    test('parseNpmDevVersion parses prerelease-based and stable-based npm @dev versions', () => {
        expect(parseNpmDevVersion('2.9.0-rc.6.dev.20261128.42.ga3bc0ea')).toEqual({
            baseVersion: '2.9.0-rc.6',
            date: '20261128',
            runNumber: '42',
            sha: 'a3bc0ea',
        });

        expect(parseNpmDevVersion('2.9.1-0.dev.20261128.7.g0012345')).toEqual({
            baseVersion: '2.9.1',
            date: '20261128',
            runNumber: '7',
            sha: '0012345',
        });

        expect(parseNpmDevVersion('2.9.0')).toBeNull();
        expect(parseNpmDevVersion('2.9.0-rc.6')).toBeNull();
    });

    test('formatLukerDisplayVersion formats npm @dev versions like git builds while leaving other builds unchanged', () => {
        expect(formatLukerDisplayVersion('2.9.0-rc.6.dev.20261128.42.ga3bc0ea'))
            .toBe('Luker 2.9.0-rc.6 \'dev\' (a3bc0ea)');

        expect(formatLukerDisplayVersion('2.9.1-0.dev.20261128.7.g0012345'))
            .toBe('Luker 2.9.1 \'dev\' (0012345)');

        expect(formatLukerDisplayVersion('2.9.0'))
            .toBe('Luker 2.9.0');

        expect(formatLukerDisplayVersion('2.9.0-rc.6', { gitBranch: 'release', gitRevision: 'a3bc0ea' }))
            .toBe('Luker 2.9.0-rc.6 \'release\' (a3bc0ea)');
    });

    test('formatCompactVersion shortens npm @dev versions and preserves regular versions', () => {
        expect(formatCompactVersion('2.9.0-rc.6.dev.20261128.42.ga3bc0ea')).toBe('2.9.0-rc.6-dev (a3bc0ea)');
        expect(formatCompactVersion('2.9.1-0.dev.20261128.7.g0012345')).toBe('2.9.1-dev (0012345)');
        expect(formatCompactVersion('2.9.0-rc.6')).toBe('2.9.0-rc.6');
        expect(formatCompactVersion('2.9.0')).toBe('2.9.0');
    });
});
