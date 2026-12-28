import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resetNativeBindingCache, resolveNativeBinding } from '../../src/native/binding.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_ADDON_PATH = path.join(REPO_ROOT, 'native-core', 'build', 'luker_native.node');

/**
 * Resolves the compiled `luker_native.node` addon path and throws loudly when
 * absent. Native profile tests never skip or return early on missing builds.
 * @returns {string}
 */
export function resolveRequiredNativeAddonPath() {
    const explicit = String(process.env.LUKER_NATIVE_ADDON ?? '').trim();
    const candidate = explicit ? path.resolve(explicit) : DEFAULT_ADDON_PATH;
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
        const message = explicit
            ? `Native addon configured via LUKER_NATIVE_ADDON does not exist: ${candidate}. Run "npm run native:build" first.`
            : `Native addon not found at ${candidate}. Run "npm run native:build" first or set LUKER_NATIVE_ADDON.`;
        throw new Error(message);
    }
    return candidate;
}

/**
 * Loads the compiled native addon binding and throws loudly on failure.
 * @returns {{ addonPath: string, binding: Record<string, any> }}
 */
export function loadRequiredNativeBinding() {
    const addonPath = resolveRequiredNativeAddonPath();
    const binding = resolveNativeBinding({
        env: { LUKER_NATIVE_ADDON: addonPath },
    });
    if (!binding) {
        throw new Error(`Expected native binding to load from ${addonPath}`);
    }
    return { addonPath, binding };
}

/**
 * Runs a sync or async callback with `LUKER_NATIVE_ADDON` / `LUKER_NATIVE_DISABLE`
 * set to toggle native vs pure JS parity paths, restoring prior env afterwards.
 * @template T
 * @param {boolean} enabled
 * @param {string} addonPath
 * @param {() => T} fn
 * @returns {T}
 */
export function withNativeAddonEnv(enabled, addonPath, fn) {
    const prevDisable = process.env.LUKER_NATIVE_DISABLE;
    const prevAddon = process.env.LUKER_NATIVE_ADDON;
    if (enabled) {
        delete process.env.LUKER_NATIVE_DISABLE;
        process.env.LUKER_NATIVE_ADDON = addonPath;
    } else {
        delete process.env.LUKER_NATIVE_ADDON;
        process.env.LUKER_NATIVE_DISABLE = '1';
    }
    resetNativeBindingCache();

    const restore = () => {
        if (prevDisable === undefined) delete process.env.LUKER_NATIVE_DISABLE;
        else process.env.LUKER_NATIVE_DISABLE = prevDisable;
        if (prevAddon === undefined) delete process.env.LUKER_NATIVE_ADDON;
        else process.env.LUKER_NATIVE_ADDON = prevAddon;
        resetNativeBindingCache();
    };

    try {
        const result = fn();
        if (result && typeof result.then === 'function') {
            return result.finally(restore);
        }
        restore();
        return result;
    } catch (error) {
        restore();
        throw error;
    }
}
