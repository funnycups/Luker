import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { serverDirectory } from '../server-directory.js';

export const NATIVE_BINDING_NAME = 'luker_native';
export const EXPECTED_NATIVE_ABI_VERSION = 1;

export const NATIVE_PLATFORM_TARGETS = Object.freeze({
    'darwin-arm64': '@funnycups/luker-native-darwin-arm64',
    'darwin-x64': '@funnycups/luker-native-darwin-x64',
    'linux-x64-gnu': '@funnycups/luker-native-linux-x64-gnu',
    'linux-arm64-gnu': '@funnycups/luker-native-linux-arm64-gnu',
    'linux-x64-musl': '@funnycups/luker-native-linux-x64-musl',
    'linux-arm64-musl': '@funnycups/luker-native-linux-arm64-musl',
    'win32-x64': '@funnycups/luker-native-win32-x64',
    'win32-arm64': '@funnycups/luker-native-win32-arm64',
    'android-arm64': '@funnycups/luker-native-android-arm64',
    'android-arm': '@funnycups/luker-native-android-arm',
    'android-x64': '@funnycups/luker-native-android-x64',
});

const defaultRequire = createRequire(import.meta.url);

/** @type {object | null | undefined} */
let cachedBinding = undefined;

/** @type {'gnu' | 'musl' | null | undefined} */
let cachedLinuxLibc = undefined;

function isMissingLinkedBindingError(error) {
    if (!error) return false;
    if (error.code === 'ERR_INVALID_MODULE') {
        return true;
    }
    const message = String(error.message ?? error);
    return message.includes(`No such module: ${NATIVE_BINDING_NAME}`)
        || message.includes(`No such binding: ${NATIVE_BINDING_NAME}`)
        || message.includes(`No such binding was linked: ${NATIVE_BINDING_NAME}`);
}

function isPackageNotFoundError(error) {
    if (!error) return false;
    return error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND';
}

/**
 * Detects whether the current Linux runtime uses glibc (`gnu`) or musl (`musl`).
 * Returns `null` on non-Linux platforms.
 *
 * @returns {'gnu' | 'musl' | null}
 */
export function detectLinuxLibc() {
    if (process.platform !== 'linux') {
        return null;
    }
    if (cachedLinuxLibc !== undefined) {
        return cachedLinuxLibc;
    }

    /** @type {'gnu' | 'musl'} */
    let detected = 'gnu';
    let determined = false;
    if (typeof process.report?.getReport === 'function') {
        try {
            const report = process.report.getReport();
            if (report?.header?.glibcVersionRuntime) {
                detected = 'gnu';
                determined = true;
            } else if (
                Array.isArray(report?.sharedObjects)
                && report.sharedObjects.some(obj => typeof obj === 'string' && obj.includes('ld-musl'))
            ) {
                detected = 'musl';
                determined = true;
            }
        } catch {
            // Runtimes where process.report throws fall through to /lib loader check.
        }
    }
    if (!determined && (fs.existsSync('/lib/ld-musl-x86_64.so.1') || fs.existsSync('/lib/ld-musl-aarch64.so.1'))) {
        detected = 'musl';
    }

    cachedLinuxLibc = detected;
    return detected;
}

/**
 * Resolves the npm optional prebuilt package name for a desktop/server runtime,
 * or `null` when no prebuilt package target exists for that platform/arch.
 *
 * @param {object} [options]
 * @param {string} [options.platform]
 * @param {string} [options.arch]
 * @param {'gnu' | 'musl' | null} [options.libc]
 * @returns {string | null}
 */
export function resolvePlatformPackageName({
    platform = process.platform,
    arch = process.arch,
    libc = platform === 'linux' ? detectLinuxLibc() : null,
} = {}) {
    if (platform === 'linux') {
        const key = `${platform}-${arch}-${libc || 'gnu'}`;
        return NATIVE_PLATFORM_TARGETS[key] ?? null;
    }
    const key = `${platform}-${arch}`;
    return NATIVE_PLATFORM_TARGETS[key] ?? null;
}

function validateNativeBinding(binding, source) {
    if (!binding || typeof binding !== 'object') {
        throw new Error(`Native binding loaded from ${source} did not return an exports object`);
    }
    if (binding.abiVersion !== EXPECTED_NATIVE_ABI_VERSION) {
        throw new Error(
            `Native binding ABI mismatch from ${source}: expected ${EXPECTED_NATIVE_ABI_VERSION}, got ${String(binding.abiVersion)}`,
        );
    }
    if (!binding.capabilities || typeof binding.capabilities !== 'object') {
        throw new Error(`Native binding loaded from ${source} is missing capabilities metadata`);
    }
    return binding;
}

/**
 * Resolves the Luker C++20 native binding using O(1) presence probes.
 * Never triggers compilation or network downloads; returns `null` when no
 * linked binding, local addon, or installed prebuilt optional package exists.
 *
 * Resolution order:
 * 1. `LUKER_NATIVE_DISABLE=1` explicitly disables native binding loading.
 * 2. `LUKER_NATIVE_ADDON=<path>` loads the specified `.node` addon and throws
 *    loudly on failure.
 * 3. `process._linkedBinding('luker_native')` for statically/independently linked
 *    mobile hosts (Android, iOS, HarmonyOS).
 * 4. Local or packaged addon at `<rootDir>/native-core/build/luker_native.node`
 *    (Docker, Electron packaged desktop, local `npm run native:build`).
 * 5. Installed platform prebuilt optional package (`@funnycups/luker-native-*`)
 *    for zero-compile npm and source-checkout runs.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.rootDir]
 * @returns {Record<string, any> | null}
 */
export function resolveNativeBinding({
    env = process.env,
    rootDir = serverDirectory,
} = {}) {
    if (String(env?.LUKER_NATIVE_DISABLE ?? '').trim() === '1') {
        return null;
    }

    const resolvedRoot = path.resolve(rootDir);
    const requireFn = resolvedRoot === path.resolve(serverDirectory)
        ? defaultRequire
        : createRequire(path.join(resolvedRoot, 'package.json'));

    const explicitAddon = String(env?.LUKER_NATIVE_ADDON ?? '').trim();
    if (explicitAddon) {
        const resolvedPath = path.resolve(explicitAddon);
        let loaded;
        try {
            loaded = requireFn(resolvedPath);
        } catch (error) {
            throw new Error(
                `Failed to load native addon from LUKER_NATIVE_ADDON=${resolvedPath}: ${error?.message ?? error}`,
                { cause: error },
            );
        }
        return validateNativeBinding(loaded, `LUKER_NATIVE_ADDON=${resolvedPath}`);
    }

    if (typeof process._linkedBinding === 'function') {
        let linked;
        let hasLinked = false;
        try {
            linked = process._linkedBinding(NATIVE_BINDING_NAME);
            hasLinked = linked !== undefined && linked !== null;
        } catch (error) {
            if (!isMissingLinkedBindingError(error)) {
                throw new Error(
                    `Failed to initialize linked native binding "${NATIVE_BINDING_NAME}": ${error?.message ?? error}`,
                    { cause: error },
                );
            }
        }
        if (hasLinked) {
            return validateNativeBinding(linked, `linkedBinding:${NATIVE_BINDING_NAME}`);
        }
    }

    const localAddonPath = path.join(resolvedRoot, 'native-core', 'build', 'luker_native.node');
    if (fs.existsSync(localAddonPath)) {
        let loaded;
        try {
            loaded = requireFn(localAddonPath);
        } catch (error) {
            throw new Error(
                `Failed to load local native addon at ${localAddonPath}: ${error?.message ?? error}`,
                { cause: error },
            );
        }
        return validateNativeBinding(loaded, localAddonPath);
    }

    const platformPkg = resolvePlatformPackageName();
    if (platformPkg) {
        let resolvedEntry;
        try {
            resolvedEntry = requireFn.resolve(platformPkg);
        } catch (error) {
            if (isPackageNotFoundError(error)) {
                return null;
            }
            throw new Error(
                `Failed to resolve prebuilt native package "${platformPkg}": ${error?.message ?? error}`,
                { cause: error },
            );
        }
        let loaded;
        try {
            loaded = requireFn(resolvedEntry);
        } catch (error) {
            throw new Error(
                `Failed to load prebuilt native package "${platformPkg}" (${resolvedEntry}): ${error?.message ?? error}`,
                { cause: error },
            );
        }
        return validateNativeBinding(loaded, `${platformPkg} (${resolvedEntry})`);
    }

    return null;
}

/**
 * Returns the cached Luker native binding exports object, or `null` when no
 * native core is attached to the current runtime.
 * @returns {Record<string, any> | null}
 */
export function getNativeBinding() {
    if (cachedBinding === undefined) {
        cachedBinding = resolveNativeBinding();
    }
    return cachedBinding;
}

/**
 * Returns true when the named native engine capability is active.
 * @param {'sqlite' | 'json' | 'image' | 'tokenizer' | 'git' | 'vector'} capability
 * @returns {boolean}
 */
export function hasNativeCapability(capability) {
    const binding = getNativeBinding();
    return Boolean(binding?.capabilities?.[capability]);
}

/**
 * Resets the module-level native binding cache.
 */
export function resetNativeBindingCache() {
    cachedBinding = undefined;
    cachedLinuxLibc = undefined;
}
