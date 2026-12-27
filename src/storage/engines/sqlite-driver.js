import { createRequire } from 'node:module';

import { getNativeBinding } from '../../native/binding.js';

const requireFromHere = createRequire(import.meta.url);

/**
 * Resolves the active SQLite Database constructor.
 *
 * Resolution order:
 * 1. Luker's embedded C++20 `native-core` SQLite engine when active in the
 *    current runtime (statically linked on Android / iOS / HarmonyOS or loaded
 *    via `LUKER_NATIVE_ADDON` / local desktop build).
 * 2. The optional desktop native addon package when no native-core SQLite
 *    engine is attached.
 *
 * Throws loudly with an actionable message if neither driver is available.
 *
 * @param {object} [options]
 * @param {() => Record<string, any> | null} [options.getBinding]
 * @param {(id: string) => any} [options.requireFn]
 * @returns {{ Database: any, driver: 'native' | 'addon' }}
 */
export function resolveSqliteDriver({
    getBinding = getNativeBinding,
    requireFn = requireFromHere,
} = {}) {
    const nativeBinding = getBinding();
    if (nativeBinding?.capabilities?.sqlite) {
        const NativeDatabase = nativeBinding?.sqlite?.Database;
        if (typeof NativeDatabase !== 'function') {
            throw new Error('Native binding reports sqlite capability, but sqlite.Database constructor is missing');
        }
        return { Database: NativeDatabase, driver: 'native' };
    }

    let addonModule;
    try {
        addonModule = requireFn('better-sqlite3');
    } catch (error) {
        throw new Error(
            `SQLite storage driver is unavailable: native-core sqlite engine is not attached and loading the desktop addon failed: ${error?.message ?? error}`,
            { cause: error },
        );
    }

    const AddonDatabase = addonModule?.default ?? addonModule;
    if (typeof AddonDatabase !== 'function') {
        throw new Error('SQLite desktop addon did not export a Database constructor');
    }
    return { Database: AddonDatabase, driver: 'addon' };
}

/**
 * Returns the active SQLite `Database` constructor.
 * @returns {any}
 */
export function loadSqliteDatabaseConstructor() {
    return resolveSqliteDriver().Database;
}
