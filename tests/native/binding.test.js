import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, test } from '@jest/globals';

import { stageNativePackage } from '../../scripts/stage-native-packages.mjs';
import {
    EXPECTED_NATIVE_ABI_VERSION,
    detectLinuxLibc,
    resetNativeBindingCache,
    resolveNativeBinding,
    resolvePlatformPackageName,
} from '../../src/native/binding.js';
import { resolveSqliteDriver } from '../../src/storage/engines/sqlite-driver.js';
import { resolveRequiredNativeAddonPath } from './_addon.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BINDING_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, 'src/native/binding.js')).href;

function resolveCurrentNativeTarget() {
    if (process.platform === 'linux') {
        const libc = detectLinuxLibc() || 'gnu';
        return `${process.platform}-${process.arch}-${libc}`;
    }
    return `${process.platform}-${process.arch}`;
}

function runRealNodeBindingProbe(rootDir) {
    const script = [
        `import { resolveNativeBinding } from ${JSON.stringify(BINDING_MODULE_URL)};`,
        `const b = resolveNativeBinding({ env: {}, rootDir: ${JSON.stringify(rootDir)} });`,
        'process.stdout.write(JSON.stringify(b ? { ping: b.ping(), abiVersion: b.abiVersion } : null));',
    ].join('\n');
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
        env: { ...process.env, LUKER_NATIVE_ADDON: '', LUKER_NATIVE_DISABLE: '' },
    }));
}

describe('native-core compiled addon binding and prebuilt staging', () => {
    const originalDisable = process.env.LUKER_NATIVE_DISABLE;
    const originalAddon = process.env.LUKER_NATIVE_ADDON;

    afterEach(() => {
        if (originalDisable === undefined) delete process.env.LUKER_NATIVE_DISABLE;
        else process.env.LUKER_NATIVE_DISABLE = originalDisable;
        if (originalAddon === undefined) delete process.env.LUKER_NATIVE_ADDON;
        else process.env.LUKER_NATIVE_ADDON = originalAddon;
        resetNativeBindingCache();
    });

    test('loads compiled luker_native.node, honors LUKER_NATIVE_DISABLE=1, and rejects broken addon paths loudly', () => {
        const addonPath = resolveRequiredNativeAddonPath();
        const binding = resolveNativeBinding({
            env: { LUKER_NATIVE_ADDON: addonPath },
        });
        expect(binding).not.toBeNull();
        expect(binding.abiVersion).toBe(EXPECTED_NATIVE_ABI_VERSION);
        expect(typeof binding.version).toBe('string');
        expect(binding.version.length).toBeGreaterThan(0);
        expect(binding.ping()).toBe('pong');
        expect(binding.capabilities).toEqual({
            sqlite: true,
            json: true,
            image: true,
            tokenizer: true,
            git: true,
            vector: true,
        });

        expect(resolveNativeBinding({
            env: { LUKER_NATIVE_DISABLE: '1', LUKER_NATIVE_ADDON: addonPath },
        })).toBeNull();

        expect(() => resolveNativeBinding({
            env: { LUKER_NATIVE_ADDON: path.join(os.tmpdir(), 'missing-luker-native.node') },
        })).toThrow(/Failed to load native addon from LUKER_NATIVE_ADDON=/);
    });

    test('discovers local build addon, staged prebuilt platform package, and throws on corrupt staged binary in real Node', () => {
        const addonPath = resolveRequiredNativeAddonPath();
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-native-stage-test-'));
        try {
            fs.writeFileSync(path.join(tmpRoot, 'package.json'), '{"name":"test-root"}\n');

            // Empty root without local build or node_modules returns null cleanly.
            expect(runRealNodeBindingProbe(tmpRoot)).toBeNull();

            // Stage real prebuilt platform package into tmpRoot/node_modules/@funnycups/luker-native-*
            const target = resolveCurrentNativeTarget();
            const pkgName = resolvePlatformPackageName();
            expect(pkgName).not.toBeNull();
            const pkgDir = path.join(tmpRoot, 'node_modules', ...pkgName.split('/'));
            const staged = stageNativePackage({
                target,
                addonPath,
                outputDir: pkgDir,
                version: '1.0.0',
            });
            expect(staged.name).toBe(pkgName);

            expect(runRealNodeBindingProbe(tmpRoot)).toEqual({
                ping: 'pong',
                abiVersion: EXPECTED_NATIVE_ABI_VERSION,
            });

            // Corrupting the staged binary must fail loudly instead of silently returning null.
            fs.writeFileSync(path.join(pkgDir, 'luker_native.node'), 'corrupt-binary');
            expect(() => runRealNodeBindingProbe(tmpRoot)).toThrow(/Failed to load prebuilt native package/);

            // Local native-core/build/luker_native.node takes precedence over node_modules.
            const localBuildDir = path.join(tmpRoot, 'native-core', 'build');
            fs.mkdirSync(localBuildDir, { recursive: true });
            fs.copyFileSync(addonPath, path.join(localBuildDir, 'luker_native.node'));
            expect(runRealNodeBindingProbe(tmpRoot)).toEqual({
                ping: 'pong',
                abiVersion: EXPECTED_NATIVE_ABI_VERSION,
            });
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('resolveSqliteDriver selects native SQLite when active', () => {
        const addonPath = resolveRequiredNativeAddonPath();
        process.env.LUKER_NATIVE_ADDON = addonPath;
        delete process.env.LUKER_NATIVE_DISABLE;
        resetNativeBindingCache();

        const resolved = resolveSqliteDriver();
        expect(resolved.driver).toBe('native');
        const db = new resolved.Database(':memory:');
        expect(db.prepare('SELECT 2 + 3 AS v').get()).toEqual({ v: 5 });
        db.close();
    });
});
