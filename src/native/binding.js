import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { serverDirectory } from '../server-directory.js';

export const NATIVE_BINDING_NAME = 'luker_native';
export const EXPECTED_NATIVE_ABI_VERSION = 1;

const defaultRequire = createRequire(import.meta.url);

/** @type {object | null | undefined} */
let cachedBinding = undefined;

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
 * Never triggers compilation or downloads; desktop source runs return `null`
 * immediately when no prebuilt addon is present.
 *
 * Resolution order:
 * 1. `LUKER_NATIVE_DISABLE=1` explicitly disables native binding loading.
 * 2. `LUKER_NATIVE_ADDON=<path>` loads the specified `.node` addon and throws
 *    loudly on failure.
 * 3. `process._linkedBinding('luker_native')` for statically linked mobile
 *    builds (Android, iOS, HarmonyOS).
 * 4. Optional local desktop build at `<serverDirectory>/native-core/build/luker_native.node`
 *    when already built on disk.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {((name: string) => any) | null} [options.linkedBinding]
 * @param {(id: string) => any} [options.requireFn]
 * @param {(p: string) => boolean} [options.existsSync]
 * @param {string} [options.rootDir]
 * @returns {Record<string, any> | null}
 */
export function resolveNativeBinding({
    env = process.env,
    linkedBinding = typeof process._linkedBinding === 'function'
        ? process._linkedBinding.bind(process)
        : null,
    requireFn = defaultRequire,
    existsSync = fs.existsSync,
    rootDir = serverDirectory,
} = {}) {
    if (String(env?.LUKER_NATIVE_DISABLE ?? '').trim() === '1') {
        return null;
    }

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

    if (typeof linkedBinding === 'function') {
        let linked;
        let hasLinked = false;
        try {
            linked = linkedBinding(NATIVE_BINDING_NAME);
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

    const localAddonPath = path.join(rootDir, 'native-core', 'build', 'luker_native.node');
    if (existsSync(localAddonPath)) {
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
 * @param {'sqlite' | 'json' | 'image' | 'tokenizer' | 'git'} capability
 * @returns {boolean}
 */
export function hasNativeCapability(capability) {
    const binding = getNativeBinding();
    return Boolean(binding?.capabilities?.[capability]);
}

/**
 * Resets the module-level native binding cache. Intended for unit tests.
 */
export function resetNativeBindingCache() {
    cachedBinding = undefined;
}
