import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
    ASSET_MANIFEST_FILENAME,
    LEGACY_VENDOR_FILES,
    resolveLatestBundleOutputDir,
    validateBundleOutputDir,
} from '../../src/frontend-bundles/prebuilt.js';
import { runFrontendBuild } from '../../src/frontend-bundles/index.js';
import getWebpackServeMiddleware from '../../src/middleware/webpack-serve.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUILD_LIB_PATH = path.join(REPO_ROOT, 'docker', 'build-lib.js');
const DOCKERFILE_PATH = path.join(REPO_ROOT, 'Dockerfile');
const ENTRYPOINT_PATH = path.join(REPO_ROOT, 'docker', 'docker-entrypoint.sh');

/** @type {string[]} */
const tempDirs = [];

function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function truncateTreeMtimesToWholeSeconds(dirPath) {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            truncateTreeMtimesToWholeSeconds(fullPath);
        } else if (entry.isFile()) {
            const stat = fs.statSync(fullPath);
            const wholeSec = Math.floor(stat.mtimeMs / 1000);
            fs.utimesSync(fullPath, wholeSec, wholeSec);
        }
    }
}

afterEach(() => {
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe('docker/build-lib.js and Docker prebuilt startup contract', () => {
    test('compiles validated bundles, stages dist/_prebuilt-bundles, and boots in Docker runtime without recompiling or pruning baked outputs', async () => {
        const scratchDir = makeTempDir('luker-build-lib-');
        const webpackRoot = path.join(scratchDir, 'dist', '_webpack');
        const prebuiltDir = path.join(scratchDir, 'dist', '_prebuilt-bundles');
        const staleDir = path.join(webpackRoot, 'stale-cache-version', 'output');
        fs.mkdirSync(staleDir, { recursive: true });
        fs.writeFileSync(path.join(staleDir, 'stale.js'), '// stale\n', 'utf8');

        const result = spawnSync(process.execPath, [BUILD_LIB_PATH], {
            cwd: scratchDir,
            env: {
                ...process.env,
                LUKER_PREBUILT_BUNDLES_DIR: '/nonexistent-prebuilt-bundles-dir',
            },
            encoding: 'utf8',
        });

        expect(result.stderr).not.toContain('No config file path set');
        expect(result.status).toBe(0);
        expect(fs.existsSync(path.join(webpackRoot, 'stale-cache-version'))).toBe(false);

        const resolved = resolveLatestBundleOutputDir(webpackRoot);
        expect(resolved.dir).toBeTruthy();
        expect(validateBundleOutputDir(resolved.dir)).toMatchObject({ valid: true });
        expect(validateBundleOutputDir(prebuiltDir)).toMatchObject({ valid: true });
        expect(fs.existsSync(path.join(prebuiltDir, ASSET_MANIFEST_FILENAME))).toBe(true);
        for (const legacyFile of LEGACY_VENDOR_FILES) {
            expect(fs.existsSync(path.join(resolved.dir, legacyFile))).toBe(true);
            expect(fs.existsSync(path.join(prebuiltDir, legacyFile))).toBe(true);
        }

        // Simulate OCI tar layer extraction truncating fractional mtimes to whole seconds.
        truncateTreeMtimesToWholeSeconds(path.join(scratchDir, 'dist'));

        // 1. Primary Docker runtime boot path via LUKER_PREBUILT_BUNDLES_DIR skips buildFrontend completely.
        const buildSpy = jest.fn();
        const middleware = getWebpackServeMiddleware({
            publicDir: path.join(REPO_ROOT, 'public'),
            prebuiltBundleDir: prebuiltDir,
            isBundlingEnabled: () => true,
            buildFrontend: buildSpy,
            isDockerRuntime: () => true,
        });
        await middleware.runWebpackCompiler({ pruneCache: true });
        expect(buildSpy).not.toHaveBeenCalled();
        expect(validateBundleOutputDir(prebuiltDir).valid).toBe(true);
        middleware.dispose();

        // 2. Even if LUKER_PREBUILT_BUNDLES_DIR is explicitly cleared, Docker runtime hits the baked dist/_webpack cache without recompiling or deleting it.
        const prevCwd = process.cwd();
        process.chdir(scratchDir);
        try {
            const warmDockerBuild = await runFrontendBuild({
                pruneCache: true,
                isDockerRuntime: true,
            });
            expect(warmDockerBuild.skipped).toBe(true);
            expect(fs.realpathSync(warmDockerBuild.outputDir)).toBe(fs.realpathSync(resolved.dir));
            expect(validateBundleOutputDir(resolved.dir).valid).toBe(true);
        } finally {
            process.chdir(prevCwd);
        }
    }, 120000);

    test('Dockerfile and docker-entrypoint.sh propagate LUKER_PREBUILT_BUNDLES_DIR while respecting explicit overrides', () => {
        const dockerfile = fs.readFileSync(DOCKERFILE_PATH, 'utf8');
        const buildStepIdx = dockerfile.indexOf('node "./docker/build-lib.js"');
        const envDeclIdx = dockerfile.indexOf('ENV LUKER_PREBUILT_BUNDLES_DIR=${APP_HOME}/dist/_prebuilt-bundles');
        expect(buildStepIdx).toBeGreaterThan(-1);
        expect(envDeclIdx).toBeGreaterThan(buildStepIdx);

        // Execute start_sillytavern logic from docker-entrypoint.sh under POSIX /bin/sh with stubbed npm/node binaries.
        const appRoot = makeTempDir('luker-entrypoint-');
        const fakeBin = path.join(appRoot, 'fake-bin');
        fs.mkdirSync(fakeBin, { recursive: true });
        fs.mkdirSync(path.join(appRoot, 'default'), { recursive: true });
        fs.mkdirSync(path.join(appRoot, 'config'), { recursive: true });
        fs.mkdirSync(path.join(appRoot, 'dist', '_prebuilt-bundles'), { recursive: true });
        fs.writeFileSync(path.join(appRoot, 'default', 'config.yaml'), 'port: 8000\n', 'utf8');

        const captureFile = path.join(appRoot, 'captured-node-env.json');
        fs.writeFileSync(path.join(fakeBin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        fs.writeFileSync(
            path.join(fakeBin, 'node'),
            [
                '#!/bin/sh',
                `printf '%s' "\${LUKER_PREBUILT_BUNDLES_DIR-<UNSET>}" > ${JSON.stringify(captureFile)}`,
                'exit 0',
                '',
            ].join('\n'),
            { mode: 0o755 },
        );

        // Extract start_sillytavern() definition from docker-entrypoint.sh so /proc/mounts Linux-only preamble is not required on macOS/BSD hosts.
        const entrypointSource = fs.readFileSync(ENTRYPOINT_PATH, 'utf8');
        const fnEndIdx = entrypointSource.indexOf('\n}\n');
        expect(fnEndIdx).toBeGreaterThan(-1);
        const startFnScript = `${entrypointSource.slice(0, fnEndIdx + 3)}\nstart_sillytavern "" "$@"\n`;
        const harnessScript = path.join(appRoot, 'run-start.sh');
        fs.writeFileSync(harnessScript, startFnScript, { mode: 0o755 });

        const baseEnv = {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
        };
        delete baseEnv.LUKER_PREBUILT_BUNDLES_DIR;

        // Unset env -> resolves $(pwd)/dist/_prebuilt-bundles
        const unsetRun = spawnSync('/bin/sh', [harnessScript], { cwd: appRoot, env: baseEnv, encoding: 'utf8' });
        expect(unsetRun.status).toBe(0);
        expect(fs.readFileSync(captureFile, 'utf8')).toBe(path.join(fs.realpathSync(appRoot), 'dist', '_prebuilt-bundles'));

        // Explicit custom path -> preserved
        const customRun = spawnSync('/bin/sh', [harnessScript], {
            cwd: appRoot,
            env: { ...baseEnv, LUKER_PREBUILT_BUNDLES_DIR: '/custom/bundles' },
            encoding: 'utf8',
        });
        expect(customRun.status).toBe(0);
        expect(fs.readFileSync(captureFile, 'utf8')).toBe('/custom/bundles');

        // Explicit empty string -> preserved (allows opt-out of prebuilt mode)
        const optOutRun = spawnSync('/bin/sh', [harnessScript], {
            cwd: appRoot,
            env: { ...baseEnv, LUKER_PREBUILT_BUNDLES_DIR: '' },
            encoding: 'utf8',
        });
        expect(optOutRun.status).toBe(0);
        expect(fs.readFileSync(captureFile, 'utf8')).toBe('');
    });
});
