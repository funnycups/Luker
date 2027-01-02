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

/** @type {NativeBindingResolution | undefined} */
let cachedResolution = undefined;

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
 * Resolves the canonical platform target key used to match prebuilt native
 * packages (e.g. `win32-x64`, `darwin-arm64`, `linux-x64-gnu`, `freebsd-x64`).
 *
 * @param {object} [options]
 * @param {string} [options.platform]
 * @param {string} [options.arch]
 * @param {'gnu' | 'musl' | null} [options.libc]
 * @returns {string}
 */
export function resolvePlatformTarget({
    platform = process.platform,
    arch = process.arch,
    libc = platform === 'linux' ? detectLinuxLibc() : null,
} = {}) {
    if (platform === 'linux') {
        return `${platform}-${arch}-${libc || 'gnu'}`;
    }
    return `${platform}-${arch}`;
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
    const key = resolvePlatformTarget({ platform, arch, libc });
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
 * @typedef {'enabled' | 'disabled' | 'missing-package' | 'unsupported-platform'} NativeBindingStatus
 * @typedef {'addon' | 'linked' | 'local' | 'package' | null} NativeBindingSourceKind
 * @typedef {{
 *   binding: Record<string, any> | null,
 *   status: NativeBindingStatus,
 *   sourceKind: NativeBindingSourceKind,
 *   source: string | null,
 *   packageName: string | null,
 *   target: string,
 * }} NativeBindingResolution
 */

/**
 * Resolves the Luker C++20 native binding together with structured status
 * metadata explaining how it was loaded or why JavaScript fallback is active.
 * Never triggers compilation or network downloads; throws loudly when a
 * present addon or installed prebuilt package fails to load or fails ABI validation.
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
 * @param {string} [options.platform]
 * @param {string} [options.arch]
 * @param {'gnu' | 'musl' | null} [options.libc]
 * @returns {NativeBindingResolution}
 */
export function resolveNativeBindingWithStatus({
    env = process.env,
    rootDir = serverDirectory,
    platform = process.platform,
    arch = process.arch,
    libc = platform === 'linux' ? detectLinuxLibc() : null,
} = {}) {
    const target = resolvePlatformTarget({ platform, arch, libc });

    if (String(env?.LUKER_NATIVE_DISABLE ?? '').trim() === '1') {
        return Object.freeze({
            binding: null,
            status: 'disabled',
            sourceKind: null,
            source: null,
            packageName: null,
            target,
        });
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
        return Object.freeze({
            binding: validateNativeBinding(loaded, `LUKER_NATIVE_ADDON=${resolvedPath}`),
            status: 'enabled',
            sourceKind: 'addon',
            source: resolvedPath,
            packageName: null,
            target,
        });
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
            return Object.freeze({
                binding: validateNativeBinding(linked, `linkedBinding:${NATIVE_BINDING_NAME}`),
                status: 'enabled',
                sourceKind: 'linked',
                source: NATIVE_BINDING_NAME,
                packageName: null,
                target,
            });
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
        return Object.freeze({
            binding: validateNativeBinding(loaded, localAddonPath),
            status: 'enabled',
            sourceKind: 'local',
            source: localAddonPath,
            packageName: null,
            target,
        });
    }

    const platformPkg = NATIVE_PLATFORM_TARGETS[target] ?? null;
    if (!platformPkg) {
        return Object.freeze({
            binding: null,
            status: 'unsupported-platform',
            sourceKind: null,
            source: null,
            packageName: null,
            target,
        });
    }

    let resolvedEntry;
    try {
        resolvedEntry = requireFn.resolve(platformPkg);
    } catch (error) {
        if (isPackageNotFoundError(error)) {
            return Object.freeze({
                binding: null,
                status: 'missing-package',
                sourceKind: null,
                source: null,
                packageName: platformPkg,
                target,
            });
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
    return Object.freeze({
        binding: validateNativeBinding(loaded, `${platformPkg} (${resolvedEntry})`),
        status: 'enabled',
        sourceKind: 'package',
        source: resolvedEntry,
        packageName: platformPkg,
        target,
    });
}

/**
 * Resolves the Luker C++20 native binding using O(1) presence probes.
 * Never triggers compilation or network downloads; returns `null` when no
 * linked binding, local addon, or installed prebuilt optional package exists.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.rootDir]
 * @param {string} [options.platform]
 * @param {string} [options.arch]
 * @param {'gnu' | 'musl' | null} [options.libc]
 * @returns {Record<string, any> | null}
 */
export function resolveNativeBinding(options = {}) {
    return resolveNativeBindingWithStatus(options).binding;
}

/**
 * Returns the cached resolution status for the Luker native core binding.
 * @returns {NativeBindingResolution}
 */
export function getNativeBindingStatus() {
    if (cachedResolution === undefined) {
        cachedResolution = resolveNativeBindingWithStatus();
    }
    return cachedResolution;
}

/**
 * Formats a concise human-readable startup log notice describing whether the
 * native core is active and how to enable it when inactive.
 *
 * @param {NativeBindingResolution} resolution
 * @returns {{ level: 'info' | 'warn', message: string }}
 */
export function formatNativeCoreStartupNotice(resolution) {
    if (resolution?.status === 'enabled' && resolution.binding) {
        const details = [];
        if (typeof resolution.binding.version === 'string' && resolution.binding.version.trim()) {
            details.push(`v${resolution.binding.version.trim()}`);
        }
        const sourceLabel = resolution.sourceKind === 'package'
            ? resolution.packageName
            : (resolution.sourceKind === 'local'
                ? 'local build'
                : (resolution.sourceKind === 'linked'
                    ? 'linked binding'
                    : (resolution.sourceKind === 'addon' ? 'custom addon' : null)));
        if (sourceLabel) {
            details.push(sourceLabel);
        }
        const enabledCapabilities = Object.entries(resolution.binding.capabilities || {})
            .filter(([, ok]) => Boolean(ok))
            .map(([name]) => name);
        const headerPart = details.join(', ');
        const capPart = enabledCapabilities.length > 0 ? enabledCapabilities.join(', ') : '';
        const summary = [headerPart, capPart].filter(Boolean).join('; ');
        return {
            level: 'info',
            message: summary ? `Enabled (${summary})` : 'Enabled',
        };
    }

    if (resolution?.status === 'disabled') {
        return {
            level: 'warn',
            message: 'Disabled via LUKER_NATIVE_DISABLE=1; using JavaScript fallback.',
        };
    }

    if (resolution?.status === 'missing-package') {
        const pkgLabel = resolution.packageName ? `prebuilt package ${resolution.packageName}` : 'prebuilt native package';
        const targetLabel = resolution.target ? ` for ${resolution.target}` : '';
        return {
            level: 'warn',
            message: `Not active (${pkgLabel} is not installed${targetLabel}). Run "npm i" (without --omit=optional) to enable it; using JavaScript fallback.`,
        };
    }

    const targetLabel = resolution?.target || resolvePlatformTarget();
    return {
        level: 'warn',
        message: `Not active (no prebuilt native package is available for ${targetLabel}). Using JavaScript fallback.`,
    };
}

/**
 * Returns the cached Luker native binding exports object, or `null` when no
 * native core is attached to the current runtime.
 * @returns {Record<string, any> | null}
 */
export function getNativeBinding() {
    return getNativeBindingStatus().binding;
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
    cachedResolution = undefined;
    cachedLinuxLibc = undefined;
}
