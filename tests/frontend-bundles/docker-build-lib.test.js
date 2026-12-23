import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from '@jest/globals';
import {
    ASSET_MANIFEST_FILENAME,
    LEGACY_VENDOR_FILES,
    resolveLatestBundleOutputDir,
    validateBundleOutputDir,
} from '../../src/frontend-bundles/prebuilt.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUILD_LIB_PATH = path.join(REPO_ROOT, 'docker', 'build-lib.js');

/** @type {string[]} */
const tempDirs = [];

function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe('docker/build-lib.js', () => {
    test('compiles validated bundles in a fresh unconfigured Node process even when LUKER_PREBUILT_BUNDLES_DIR is set', () => {
        const scratchDir = makeTempDir('luker-build-lib-');
        const webpackRoot = path.join(scratchDir, 'dist', '_webpack');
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
        expect(fs.existsSync(path.join(resolved.dir, ASSET_MANIFEST_FILENAME))).toBe(true);
        for (const legacyFile of LEGACY_VENDOR_FILES) {
            expect(fs.existsSync(path.join(resolved.dir, legacyFile))).toBe(true);
        }
    }, 120000);
});
