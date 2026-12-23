import path from 'node:path';

import {
    getNamedDocRepo,
    getSettingsRepo,
    getStorageEngine,
    isReadOnly,
    isStorageInitialized,
} from '../storage/index.js';
import { isPlainRecord } from '../storage/json-utils.js';
import { runGatedWrite } from '../sync/in-progress-gate.js';
import { registerSyncHooks } from '../sync/pipeline/sync-hooks.js';
import {
    NEUTRAL_THEME_DEFAULTS,
    RETIRED_THEME_PREFERENCE_KEYS,
    THEME_LAYOUT_DEFAULT_KEYS,
    THEME_SKIN_SCALAR_KEYS,
    deepEqualJson,
    getBuiltinTheme,
    getBuiltinThemeStylesheetText,
    isBuiltinThemeName,
    isEquivalentBuiltinPalettes,
    isHistoricallySeededBuiltinTheme,
    isLegacyShippedLensCss,
    isUnmodifiedLegacyBuiltinTheme,
    listBuiltinThemeNames,
    stripInternalThemeFields,
} from './builtin-themes.js';

export const THEME_POWER_USER_KEYS = Object.freeze([
    ...THEME_SKIN_SCALAR_KEYS,
    ...THEME_LAYOUT_DEFAULT_KEYS,
]);

/** @type {WeakMap<object, Set<string>>} */
const migratedByEngine = new WeakMap();
/** @type {WeakMap<object, Map<string, { promise: Promise<void>, gen: string }>>} */
const inFlightByEngine = new WeakMap();
/** @type {WeakMap<object, { global: number, byHandle: Map<string, number> }>} */
const generationByEngine = new WeakMap();

async function runWithOptionalSyncGate(userRoot, handle, fn) {
    if (typeof userRoot === 'string' && userRoot.length > 0) {
        return runGatedWrite({ userRoot, handle }, fn);
    }
    return fn();
}

function getEngineMigratedSet(engine) {
    let set = migratedByEngine.get(engine);
    if (!set) {
        set = new Set();
        migratedByEngine.set(engine, set);
    }
    return set;
}

function getEngineInFlightMap(engine) {
    let map = inFlightByEngine.get(engine);
    if (!map) {
        map = new Map();
        inFlightByEngine.set(engine, map);
    }
    return map;
}

function getEngineGenerationState(engine) {
    let state = generationByEngine.get(engine);
    if (!state) {
        state = { global: 0, byHandle: new Map() };
        generationByEngine.set(engine, state);
    }
    return state;
}

function getHandleGeneration(engine, handle) {
    const state = getEngineGenerationState(engine);
    return `${state.global}:${state.byHandle.get(handle) || 0}`;
}

export function stripCustomSuffix(name) {
    let clean = String(name || '').trim();
    while (/\s+\(Custom(?:\s+\d+)?\)$/i.test(clean)) {
        clean = clean.replace(/\s+\(Custom(?:\s+\d+)?\)$/i, '').trim();
    }
    return clean || 'Custom';
}

function pickUniqueCustomThemeName(baseName, existingNames) {
    const cleanBase = stripCustomSuffix(baseName);
    let candidate = `${cleanBase} (Custom)`;
    let counter = 2;
    while (existingNames.has(candidate) || isBuiltinThemeName(candidate)) {
        candidate = `${cleanBase} (Custom ${counter})`;
        counter += 1;
    }
    existingNames.add(candidate);
    return candidate;
}

function stripNameForContentCompare(doc) {
    const comparable = stripInternalThemeFields(doc);
    delete comparable.name;
    for (const retiredKey of RETIRED_THEME_PREFERENCE_KEYS) {
        delete comparable[retiredKey];
    }
    return comparable;
}

async function findEquivalentCustomThemeName(namedDocRepo, handle, cleanBase, candidateDoc, existingNames) {
    const escapedBase = cleanBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`^${escapedBase} \\(Custom(?: \\d+)?\\)$`, 'i');
    const candidateComparable = stripNameForContentCompare(candidateDoc);
    const primaryCustomName = `${cleanBase} (Custom)`;
    const candidates = [...existingNames]
        .filter((name) => pattern.test(name) && !isBuiltinThemeName(name))
        .sort((a, b) => {
            if (a === primaryCustomName) return -1;
            if (b === primaryCustomName) return 1;
            return a.localeCompare(b);
        });
    for (const existingName of candidates) {
        const readResult = await namedDocRepo.read(handle, 'themes', existingName);
        if (!readResult.exists || !readResult.valid || !isPlainRecord(readResult.value)) {
            continue;
        }
        if (deepEqualJson(stripNameForContentCompare(readResult.value), candidateComparable)) {
            return existingName;
        }
    }
    return null;
}

function buildMigratedThemeDoc(newName, baseDoc, powerUser, legacyCss, legacyPalettes) {
    const doc = {
        ...stripInternalThemeFields(baseDoc),
        name: newName,
    };
    for (const retiredKey of RETIRED_THEME_PREFERENCE_KEYS) {
        delete doc[retiredKey];
    }
    if (isPlainRecord(powerUser)) {
        for (const key of THEME_POWER_USER_KEYS) {
            if (powerUser[key] !== undefined) {
                doc[key] = powerUser[key];
            }
        }
    }
    doc.custom_css = legacyCss;
    const resolvedPalettes = isPlainRecord(legacyPalettes)
        ? legacyPalettes
        : (isPlainRecord(baseDoc?.palettes) ? baseDoc.palettes : null);
    if (resolvedPalettes) {
        doc.palettes = JSON.parse(JSON.stringify(resolvedPalettes));
    } else {
        delete doc.palettes;
    }
    return doc;
}

async function loadExistingThemeNameSet(namedDocRepo, handle) {
    const entries = await namedDocRepo.list(handle, 'themes');
    const names = new Set(listBuiltinThemeNames());
    for (const entry of entries) {
        const name = entry?.key?.name;
        if (typeof name === 'string' && name.length > 0) {
            names.add(name);
        }
    }
    return names;
}

async function findLegacyThemesToDelete(namedDocRepo, handle) {
    const toDelete = [];
    let hadCorruptShadowedTheme = false;
    for (const builtinName of listBuiltinThemeNames()) {
        if (!isHistoricallySeededBuiltinTheme(builtinName)) {
            continue;
        }
        const readResult = await namedDocRepo.read(handle, 'themes', builtinName);
        if (!readResult.exists) {
            continue;
        }
        if (!readResult.valid || readResult.value == null) {
            console.error(`[theme-migration] Corrupt user theme "${builtinName}" for handle "${handle}": ${readResult.detail || 'invalid JSON'}`);
            hadCorruptShadowedTheme = true;
            continue;
        }
        if (isUnmodifiedLegacyBuiltinTheme(builtinName, readResult.value)) {
            toDelete.push(builtinName);
        }
    }
    return { toDelete, hadCorruptShadowedTheme };
}

function hasLegacyThemeSettingsFields(settingsDoc) {
    if (!isPlainRecord(settingsDoc) || !isPlainRecord(settingsDoc.power_user)) {
        return false;
    }
    const pu = settingsDoc.power_user;
    if (
        Object.prototype.hasOwnProperty.call(pu, 'custom_css')
        || Object.prototype.hasOwnProperty.call(pu, 'palettes')
    ) {
        return true;
    }
    return THEME_POWER_USER_KEYS.some((key) => Object.prototype.hasOwnProperty.call(pu, key));
}

function isValidLayoutValue(key, value) {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
        return false;
    }
    if (key === 'chat_display') {
        return value >= 0 && value <= 2;
    }
    if (key === 'avatar_style') {
        return value >= 0 && value <= 3;
    }
    return false;
}

function resolveThemeLayoutBaseValue(key, themeDoc) {
    if (isPlainRecord(themeDoc) && isValidLayoutValue(key, themeDoc[key])) {
        return themeDoc[key];
    }
    return NEUTRAL_THEME_DEFAULTS[key];
}

async function applyLegacyThemeMigration(namedDocRepo, settingsRepo, handle) {
    /** @type {Set<string> | null} */
    let existingNames = null;
    const getExistingNames = async () => {
        if (!existingNames) {
            existingNames = await loadExistingThemeNameSet(namedDocRepo, handle);
        }
        return existingNames;
    };

    let hadCorruptShadowedTheme = false;

    // 1. Only clean up unmodified copies of historically seeded built-in themes.
    //    Modified copies and user themes whose names match newly added built-ins
    //    stay untouched under their original name (user-wins + source disambiguation).
    for (const builtinName of listBuiltinThemeNames()) {
        if (!isHistoricallySeededBuiltinTheme(builtinName)) {
            continue;
        }
        const readResult = await namedDocRepo.read(handle, 'themes', builtinName);
        if (!readResult.exists) {
            continue;
        }
        if (!readResult.valid || readResult.value == null) {
            console.error(`[theme-migration] Corrupt user theme "${builtinName}" for handle "${handle}": ${readResult.detail || 'invalid JSON'}`);
            hadCorruptShadowedTheme = true;
            continue;
        }
        if (isUnmodifiedLegacyBuiltinTheme(builtinName, readResult.value)) {
            await namedDocRepo.delete(handle, 'themes', builtinName);
        }
    }

    // 2. Strip legacy theme fields from settings.json, preserving unsaved CSS/palettes,
    //    merging residual skin scalars into the active user theme, and moving layout
    //    overrides into power_user.theme_overrides[activeThemeKey].
    let settingsRead;
    try {
        settingsRead = await settingsRepo.read(handle);
    } catch (err) {
        if (err instanceof SyntaxError) {
            return false;
        }
        throw err;
    }
    if (settingsRead.exists && !settingsRead.valid) {
        return false;
    }
    const settingsDoc = settingsRead.exists ? settingsRead.value : null;
    if (!hasLegacyThemeSettingsFields(settingsDoc)) {
        return !hadCorruptShadowedTheme;
    }

    const pu = settingsDoc.power_user;
    const legacyCss = typeof pu.custom_css === 'string' ? pu.custom_css : '';
    const legacyPalettes = isPlainRecord(pu.palettes) ? pu.palettes : null;
    let activeName = typeof pu.theme === 'string' ? pu.theme : '';
    const hasCustomCssPayload = legacyCss.trim().length > 0;
    const hasCustomPalettesPayload = legacyPalettes !== null && Object.keys(legacyPalettes).length > 0;

    let activeBuiltinDoc = isBuiltinThemeName(activeName) ? getBuiltinTheme(activeName) : null;
    let activeUserDoc = null;
    let hasCollidingUserTheme = false;
    if (activeName) {
        const activeUserRead = await namedDocRepo.read(handle, 'themes', activeName);
        if (activeUserRead.exists) {
            if (!activeUserRead.valid) {
                if (pu.theme_source !== 'builtin') {
                    return false;
                }
            } else {
                hasCollidingUserTheme = isPlainRecord(activeUserRead.value);
                if (pu.theme_source !== 'builtin' && hasCollidingUserTheme) {
                    activeUserDoc = activeUserRead.value;
                }
            }
        }
    }

    if (hasCustomCssPayload || hasCustomPalettesPayload) {
        const activeDoc = activeUserDoc || activeBuiltinDoc || null;
        const comparingAgainstBuiltin = !activeUserDoc && Boolean(activeBuiltinDoc);

        const currentBuiltinStylesheet = comparingAgainstBuiltin && activeBuiltinDoc?.builtin_stylesheet
            ? getBuiltinThemeStylesheetText(activeBuiltinDoc)
            : '';
        const isUnmodifiedBuiltinLens = comparingAgainstBuiltin
            && Boolean(activeBuiltinDoc?.builtin_stylesheet)
            && (isLegacyShippedLensCss(legacyCss) || (Boolean(currentBuiltinStylesheet) && legacyCss === currentBuiltinStylesheet));
        const alreadySavedInActiveUserTheme = isPlainRecord(activeUserDoc)
            && String(activeUserDoc.custom_css || '') === legacyCss;
        const hasUnsavedCss = hasCustomCssPayload && !isUnmodifiedBuiltinLens && !alreadySavedInActiveUserTheme;

        const activePalettes = isPlainRecord(activeDoc?.palettes) ? activeDoc.palettes : null;
        const palettesMatchActive = comparingAgainstBuiltin
            ? isEquivalentBuiltinPalettes(activeName, legacyPalettes, activePalettes)
            : deepEqualJson(legacyPalettes, activePalettes);
        const hasUnsavedPalettes = hasCustomPalettesPayload && !palettesMatchActive;

        if (hasUnsavedCss || hasUnsavedPalettes) {
            const names = await getExistingNames();
            const cleanBase = stripCustomSuffix(activeName || 'Custom');
            const baseDoc = activeDoc || {};
            const effectiveCss = hasCustomCssPayload && !isUnmodifiedBuiltinLens
                ? legacyCss
                : (comparingAgainstBuiltin && activeBuiltinDoc?.builtin_stylesheet
                    ? currentBuiltinStylesheet
                    : String(baseDoc.custom_css || ''));
            const candidateTheme = buildMigratedThemeDoc(cleanBase, baseDoc, pu, effectiveCss, legacyPalettes);
            const reusableName = await findEquivalentCustomThemeName(namedDocRepo, handle, cleanBase, candidateTheme, names);
            if (reusableName) {
                pu.theme = reusableName;
                const reusedRead = await namedDocRepo.read(handle, 'themes', reusableName);
                activeUserDoc = reusedRead.exists && reusedRead.valid && isPlainRecord(reusedRead.value)
                    ? reusedRead.value
                    : { ...candidateTheme, name: reusableName };
            } else {
                const newName = pickUniqueCustomThemeName(cleanBase, names);
                const migratedTheme = { ...candidateTheme, name: newName };
                await namedDocRepo.save(handle, 'themes', newName, migratedTheme);
                pu.theme = newName;
                activeUserDoc = migratedTheme;
            }
            delete pu.theme_source;
            activeName = pu.theme;
            activeBuiltinDoc = isBuiltinThemeName(activeName) ? getBuiltinTheme(activeName) : null;
            hasCollidingUserTheme = true;
        }
    }

    // 3. When the active theme is a user custom theme, strip retired global preference
    //    keys and merge any differing residual skin scalars back into the user theme document.
    if (activeName && isPlainRecord(activeUserDoc)) {
        const mergedUserDoc = { ...stripInternalThemeFields(activeUserDoc), name: activeName };
        let userDocMutated = false;
        for (const retiredKey of RETIRED_THEME_PREFERENCE_KEYS) {
            if (Object.prototype.hasOwnProperty.call(mergedUserDoc, retiredKey)) {
                delete mergedUserDoc[retiredKey];
                userDocMutated = true;
            }
        }
        for (const key of THEME_SKIN_SCALAR_KEYS) {
            if (Object.prototype.hasOwnProperty.call(pu, key) && pu[key] !== undefined) {
                if (!deepEqualJson(pu[key], mergedUserDoc[key])) {
                    mergedUserDoc[key] = pu[key];
                    userDocMutated = true;
                }
            }
        }
        if (userDocMutated) {
            await namedDocRepo.save(handle, 'themes', activeName, mergedUserDoc);
            activeUserDoc = mergedUserDoc;
        }
    }

    // 4. Preserve legacy document-mode click_to_edit migration, then move differing
    //    chat_display / avatar_style values into power_user.theme_overrides[activeThemeKey].
    if (pu.click_to_edit === undefined && pu.chat_display === 2) {
        pu.click_to_edit = true;
    }

    const effectiveActiveDoc = activeUserDoc || activeBuiltinDoc || null;
    if (activeName && effectiveActiveDoc) {
        const activeIsBuiltin = !activeUserDoc && Boolean(activeBuiltinDoc);
        const activeThemeKey = activeIsBuiltin && hasCollidingUserTheme
            ? `builtin:${activeName}`
            : activeName;

        for (const key of THEME_LAYOUT_DEFAULT_KEYS) {
            if (!Object.prototype.hasOwnProperty.call(pu, key) || !isValidLayoutValue(key, pu[key])) {
                continue;
            }
            const existingOverrideEntry = isPlainRecord(pu.theme_overrides) && isPlainRecord(pu.theme_overrides[activeThemeKey])
                ? pu.theme_overrides[activeThemeKey]
                : null;
            if (existingOverrideEntry && Object.prototype.hasOwnProperty.call(existingOverrideEntry, key)) {
                continue;
            }
            const baseDefault = resolveThemeLayoutBaseValue(key, effectiveActiveDoc);
            if (pu[key] !== baseDefault) {
                if (!isPlainRecord(pu.theme_overrides)) {
                    pu.theme_overrides = {};
                }
                if (!isPlainRecord(pu.theme_overrides[activeThemeKey])) {
                    pu.theme_overrides[activeThemeKey] = {};
                }
                pu.theme_overrides[activeThemeKey][key] = pu[key];
            }
        }
    }

    // 5. Physically delete retired settings.json theme keys idempotently.
    delete pu.custom_css;
    delete pu.palettes;
    for (const key of THEME_POWER_USER_KEYS) {
        delete pu[key];
    }
    await settingsRepo.save(handle, settingsDoc);
    return !hadCorruptShadowedTheme;
}

async function runMigrationForHandle(handle, userRoot = null) {
    const namedDocRepo = getNamedDocRepo();
    const settingsRepo = getSettingsRepo();

    // Read settings first so a corrupt settings document aborts cleanly before
    // any shadowed user theme is renamed or deleted, leaving the regular
    // settings endpoints to surface 422 without stranding pu.theme pointers.
    let settingsRead;
    try {
        settingsRead = await settingsRepo.read(handle);
    } catch (err) {
        if (err instanceof SyntaxError) {
            return false;
        }
        throw err;
    }
    if (settingsRead.exists && !settingsRead.valid) {
        return false;
    }

    // Read-only preflight so already-migrated or clean users never acquire the
    // sync write gate or emit dirty notifications.
    const { toDelete, hadCorruptShadowedTheme } = await findLegacyThemesToDelete(namedDocRepo, handle);
    const settingsDoc = settingsRead.exists ? settingsRead.value : null;
    const hasLegacySettings = hasLegacyThemeSettingsFields(settingsDoc);
    if (toDelete.length === 0 && !hasLegacySettings) {
        return !hadCorruptShadowedTheme;
    }

    if (hasLegacySettings) {
        const pu = settingsDoc.power_user;
        const activeName = typeof pu.theme === 'string' ? pu.theme : '';
        if (activeName && pu.theme_source !== 'builtin') {
            const activeUserRead = await namedDocRepo.read(handle, 'themes', activeName);
            if (activeUserRead.exists && !activeUserRead.valid) {
                return false;
            }
        }
    }

    return runWithOptionalSyncGate(userRoot, handle, () =>
        applyLegacyThemeMigration(namedDocRepo, settingsRepo, handle));
}

/**
 * Ensures legacy seeded built-in themes and persisted `power_user.custom_css` /
 * `power_user.palettes` fields have been migrated for `handle`. Memoized per
 * active storage engine instance so repeated requests incur zero I/O, and only
 * acquires the sync write gate when migration actually mutates state.
 * @param {string} handle
 * @param {string | null} [userRoot=null]
 */
export async function ensureLegacyThemesMigrated(handle, userRoot = null) {
    if (!handle || !isStorageInitialized() || isReadOnly()) {
        return;
    }
    const engine = getStorageEngine();
    const migrated = getEngineMigratedSet(engine);
    const inFlight = getEngineInFlightMap(engine);

    while (!migrated.has(handle)) {
        let entry = inFlight.get(handle);
        if (!entry) {
            const startGen = getHandleGeneration(engine, handle);
            const promise = runMigrationForHandle(handle, userRoot)
                .then((completed) => {
                    if (completed && getHandleGeneration(engine, handle) === startGen) {
                        migrated.add(handle);
                    }
                })
                .finally(() => {
                    if (inFlight.get(handle) === entry) {
                        inFlight.delete(handle);
                    }
                });
            entry = { promise, gen: startGen };
            inFlight.set(handle, entry);
        }
        await entry.promise;
        // If no invalidation happened while the task ran, stop here even when
        // migration returned false (e.g. corrupt JSON) to avoid spinning.
        if (getHandleGeneration(engine, handle) === entry.gen) {
            return;
        }
    }
}

/**
 * Clears the memoized migration flag for `handle` (e.g. after restoring a
 * backup or importing a data archive that may contain legacy theme data).
 * @param {string} [handle]
 */
export function invalidateLegacyThemeMigration(handle) {
    if (!isStorageInitialized()) {
        return;
    }
    const engine = getStorageEngine();
    const genState = getEngineGenerationState(engine);
    const migrated = migratedByEngine.get(engine);
    if (handle) {
        genState.byHandle.set(handle, (genState.byHandle.get(handle) || 0) + 1);
        migrated?.delete(handle);
    } else {
        genState.global += 1;
        genState.byHandle.clear();
        migrated?.clear();
    }
}

/**
 * Runs legacy theme migration across all user directories at server startup.
 * @param {import('../users.js').UserDirectoryList[]} directoriesList
 */
export async function migrateLegacyThemesForAllUsers(directoriesList) {
    if (!Array.isArray(directoriesList) || !isStorageInitialized() || isReadOnly()) {
        return;
    }
    for (const directories of directoriesList) {
        const handle = directories?.root ? path.basename(directories.root) : '';
        if (!handle) continue;
        try {
            await ensureLegacyThemesMigrated(handle, directories.root);
        } catch (err) {
            console.error(`Legacy theme migration failed for user "${handle}":`, err);
        }
    }
}

function isThemeOrSettingsSyncPath(relPath, owner) {
    if (typeof relPath !== 'string' || !relPath) {
        return false;
    }
    const normalized = relPath.replace(/\\/g, '/');
    if (normalized === 'settings.json') {
        return true;
    }
    let themesPrefix = 'themes/';
    const root = owner?.directories?.root || owner?.userRoot;
    const themesDir = owner?.directories?.themes;
    if (typeof root === 'string' && typeof themesDir === 'string') {
        const rel = path.relative(root, themesDir).split(path.sep).join('/');
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            themesPrefix = rel.endsWith('/') ? rel : `${rel}/`;
        }
    }
    return normalized.startsWith(themesPrefix);
}

/** @type {(() => void) | null} */
let registeredThemeSyncHookUnregister = null;

/**
 * Registers an idempotent `afterReconcile` sync hook that invalidates the
 * in-memory legacy theme migration cache whenever sync modifies `settings.json`
 * or any file under `themes/`. Strictly zero I/O (runs inside sync locks).
 * @returns {() => void} Unregister function
 */
function registerThemeMigrationSyncHooks() {
    if (registeredThemeSyncHookUnregister) {
        return registeredThemeSyncHookUnregister;
    }
    const unregister = registerSyncHooks({
        afterReconcile: (owner, report) => {
            if (!owner?.handle || !report) {
                return;
            }
            const touched = [
                ...(Array.isArray(report.written) ? report.written : []),
                ...(Array.isArray(report.deleted) ? report.deleted : []),
            ];
            if (touched.some((relPath) => isThemeOrSettingsSyncPath(relPath, owner))) {
                invalidateLegacyThemeMigration(owner.handle);
            }
        },
    });
    registeredThemeSyncHookUnregister = () => {
        unregister();
        registeredThemeSyncHookUnregister = null;
    };
    return registeredThemeSyncHookUnregister;
}

registerThemeMigrationSyncHooks();
