import { InvalidArgumentError, NotFoundError } from '../storage/errors.js';
import { getNamedDocRepo, getSettingsRepo, getStorageEngine } from '../storage/index.js';
import { cloneJsonRecord, encodeJsonPointerSegment, isPlainRecord } from '../storage/json-utils.js';
import { assertSafeRepoName } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { withCompositeWorldMutation } from '../storage/world-reference-coordination.js';
import { rollbackStagedTrashEntry, stageTrashEntry, withOptionalSyncGate } from '../trash/service.js';
import {
    getBuiltinTheme,
    isBuiltinThemeName,
    listBuiltinThemeNames,
    listBuiltinThemes,
    stripInternalThemeFields,
} from './builtin-themes.js';
import {
    ThemeConflictError,
    ThemeNotFoundError,
    ThemeReadOnlyError,
    ThemeValidationError,
} from './errors.js';
import { ensureLegacyThemesMigrated } from './theme-migration.js';

function resolveOwner(owner) {
    const handle = String(owner?.handle || '').trim();
    if (!handle) {
        throw new ThemeValidationError('Invalid theme owner: missing handle.');
    }
    return {
        handle,
        directories: owner?.directories ?? null,
    };
}

function hasDirtyInternalThemeFields(doc) {
    return isPlainRecord(doc) && (
        Object.prototype.hasOwnProperty.call(doc, 'builtin')
        || Object.prototype.hasOwnProperty.call(doc, 'builtin_stylesheet')
        || Object.prototype.hasOwnProperty.call(doc, 'source')
        || Object.prototype.hasOwnProperty.call(doc, '_summary')
    );
}

function assertSafeThemeLookupName(raw) {
    if (typeof raw !== 'string') {
        throw new ThemeValidationError('Each theme name must be a non-empty string.');
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\\x00]/.test(trimmed)) {
        throw new ThemeValidationError('Invalid theme name.');
    }
    return trimmed;
}

function assertSafeThemeRepoName(rawName) {
    try {
        return assertSafeRepoName(rawName);
    } catch (err) {
        if (err instanceof InvalidArgumentError) {
            throw new ThemeValidationError(err.message);
        }
        throw err;
    }
}

async function listUserThemeNames(handle) {
    const entries = await getNamedDocRepo().list(handle, 'themes');
    const userNameSet = new Set();
    for (const entry of entries) {
        const name = entry?.key?.name;
        if (typeof name === 'string' && name.length > 0) {
            userNameSet.add(name);
        }
    }
    return [...userNameSet].sort((a, b) => a.localeCompare(b));
}

async function readUserThemesWithNames(handle) {
    const entries = await getNamedDocRepo().listWithDocs(handle, 'themes');
    return entries.map((entry) => {
        if (isPlainRecord(entry.doc)) {
            if (typeof entry.doc.name !== 'string' || !entry.doc.name) {
                return { ...entry.doc, name: entry.name };
            }
            return entry.doc;
        }
        return { name: entry.name };
    });
}

/**
 * Returns the canonical theme directory listing with built-in and user partitions.
 * @param {{ handle: string, directories?: object }} owner
 * @returns {Promise<{ names: string[], builtin: string[], user: string[] }>}
 */
export async function getThemeDirectory(owner) {
    const { handle, directories } = resolveOwner(owner);
    await ensureLegacyThemesMigrated(handle, directories?.root);
    const builtinNames = listBuiltinThemeNames();
    const userNames = await listUserThemeNames(handle);
    const names = [...new Set([...builtinNames, ...userNames])].sort((a, b) => a.localeCompare(b));
    return { names, builtin: builtinNames, user: userNames };
}

/**
 * Lists built-in and user themes for `owner`.
 * @param {{ handle: string, directories?: object }} owner
 * @returns {Promise<{ names: string[], builtin: string[], user: string[] }>}
 */
export async function listThemes(owner) {
    return getThemeDirectory(owner);
}

/**
 * Reads a theme document honoring optional `source` (`'builtin'` or `'user'`).
 * Strips any internal server-managed fields leaked into user theme records.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} name
 * @param {{ source?: string, includeEnvelope?: boolean }} [options]
 * @returns {Promise<any>}
 */
export async function getTheme(owner, name, { source = '', includeEnvelope = false } = {}) {
    const { handle, directories } = resolveOwner(owner);
    const themeName = String(name || '');
    if (!themeName) {
        throw new ThemeValidationError('Expected a document name.');
    }
    const normalizedSource = source === undefined || source === '' ? '' : String(source);
    if (normalizedSource !== '' && normalizedSource !== 'builtin' && normalizedSource !== 'user') {
        throw new ThemeValidationError('Theme source must be "builtin" or "user".');
    }

    if (normalizedSource === 'builtin') {
        const builtinTheme = getBuiltinTheme(themeName);
        if (!builtinTheme) {
            if (includeEnvelope) {
                return { exists: false, valid: false, source: 'builtin', resource: `themes:builtin:${themeName}`, value: null, cacheEntry: null };
            }
            throw new ThemeNotFoundError('Document does not exist.', { details: { resource: `themes:builtin:${themeName}` } });
        }
        return includeEnvelope
            ? { exists: true, valid: true, source: 'builtin', resource: `themes:builtin:${themeName}`, value: builtinTheme, cacheEntry: null }
            : builtinTheme;
    }

    await ensureLegacyThemesMigrated(handle, directories?.root);
    let result;
    try {
        result = await getNamedDocRepo().read(handle, 'themes', themeName);
    } catch (error) {
        if (error instanceof InvalidArgumentError) {
            result = { exists: false, valid: false, value: null, cacheEntry: null };
        } else {
            throw error;
        }
    }
    if (result.exists) {
        if (!result.valid) {
            const detail = result.detail || 'Document is not valid JSON.';
            if (includeEnvelope) {
                return { exists: true, valid: false, source: 'user', resource: `themes:${themeName}`, value: null, cacheEntry: null, detail };
            }
            throw new ThemeValidationError(detail, { code: 'invalid_resource', status: 422 });
        }
        const rawDoc = result.value;
        const dirty = hasDirtyInternalThemeFields(rawDoc);
        const value = dirty ? stripInternalThemeFields(rawDoc) : rawDoc;
        return includeEnvelope
            ? { exists: true, valid: true, source: 'user', resource: `themes:${themeName}`, value, cacheEntry: dirty ? null : result.cacheEntry }
            : value;
    }

    if (normalizedSource === '') {
        const builtinTheme = getBuiltinTheme(themeName);
        if (builtinTheme) {
            return includeEnvelope
                ? { exists: true, valid: true, source: 'builtin', resource: `themes:builtin:${themeName}`, value: builtinTheme, cacheEntry: null }
                : builtinTheme;
        }
    }

    if (includeEnvelope) {
        return { exists: false, valid: false, source: normalizedSource || null, resource: `themes:${themeName}`, value: null, cacheEntry: null };
    }
    throw new ThemeNotFoundError('Document does not exist.', { details: { resource: `themes:${themeName}` } });
}

/**
 * Loads themes and theme directory metadata for settings assembly using the
 * canonical user-vs-builtin precedence and disambiguation rules.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ includeContents?: boolean, selectedThemeName?: string, selectedThemeSource?: string }} [options]
 * @returns {Promise<{ themes: Array<Record<string, any>>, theme_directory: { names: string[], builtin: string[], user: string[] } }>}
 */
export async function loadThemesForSettings(owner, {
    includeContents = true,
    selectedThemeName = '',
    selectedThemeSource = undefined,
} = {}) {
    const { handle, directories } = resolveOwner(owner);
    await ensureLegacyThemesMigrated(handle, directories?.root);

    const builtinNames = listBuiltinThemeNames();
    const builtinSet = new Set(builtinNames);
    const normalizedSource = selectedThemeSource === 'builtin' || selectedThemeSource === 'user'
        ? selectedThemeSource
        : undefined;

    if (includeContents) {
        const builtinThemes = listBuiltinThemes();
        const userThemes = await readUserThemesWithNames(handle);
        const userNameSet = new Set();
        const combined = [];
        for (const userTheme of userThemes) {
            if (userTheme?.name) {
                const cleanUserTheme = stripInternalThemeFields(userTheme);
                userNameSet.add(userTheme.name);
                if (builtinSet.has(userTheme.name)) {
                    combined.push({ ...cleanUserTheme, source: 'user', builtin: false });
                } else {
                    combined.push(cleanUserTheme);
                }
            }
        }
        for (const builtinTheme of builtinThemes) {
            combined.push({ ...builtinTheme, source: 'builtin', builtin: true });
        }
        combined.sort((a, b) => {
            const cmp = a.name.localeCompare(b.name);
            if (cmp !== 0) return cmp;
            return (a.builtin ? 1 : 0) - (b.builtin ? 1 : 0);
        });
        const userNames = [...userNameSet].sort((a, b) => a.localeCompare(b));
        const allNames = [...new Set([...builtinNames, ...userNames])].sort((a, b) => a.localeCompare(b));
        return {
            themes: combined,
            theme_directory: { names: allNames, builtin: builtinNames, user: userNames },
        };
    }

    const userNames = await listUserThemeNames(handle);
    const userNameSet = new Set(userNames);
    const allNames = [...new Set([...builtinNames, ...userNames])].sort((a, b) => a.localeCompare(b));

    let selectedDoc = null;
    let resolvedSelectedSource = null;
    if (typeof selectedThemeName === 'string' && selectedThemeName) {
        const candidateSources = normalizedSource === 'builtin'
            ? ['builtin', 'user']
            : ['user', 'builtin'];

        for (const candidateSource of candidateSources) {
            if (candidateSource === 'user' && userNameSet.has(selectedThemeName)) {
                const readResult = await getNamedDocRepo().read(handle, 'themes', selectedThemeName);
                if (readResult.exists && !readResult.valid) {
                    // Do not mask a corrupt user theme behind a built-in theme.
                    break;
                }
                const raw = readResult.exists && readResult.valid ? readResult.value : null;
                if (isPlainRecord(raw)) {
                    const clean = stripInternalThemeFields(raw);
                    const stamped = typeof clean.name === 'string' && clean.name
                        ? clean
                        : { ...clean, name: selectedThemeName };
                    selectedDoc = { ...stamped, source: 'user', builtin: false };
                    resolvedSelectedSource = 'user';
                    break;
                }
            } else if (candidateSource === 'builtin' && isBuiltinThemeName(selectedThemeName)) {
                const builtin = getBuiltinTheme(selectedThemeName);
                if (builtin) {
                    selectedDoc = { ...builtin, source: 'builtin', builtin: true };
                    resolvedSelectedSource = 'builtin';
                    break;
                }
            }
        }
    }

    const themes = [];
    for (const name of allNames) {
        if (userNameSet.has(name)) {
            if (selectedDoc && name === selectedThemeName && resolvedSelectedSource === 'user') {
                themes.push(selectedDoc);
            } else {
                themes.push({ name, source: 'user', builtin: false, _summary: true });
            }
        }
        if (builtinSet.has(name)) {
            if (selectedDoc && name === selectedThemeName && resolvedSelectedSource === 'builtin') {
                themes.push(selectedDoc);
            } else {
                themes.push({ name, source: 'builtin', builtin: true, _summary: true });
            }
        }
    }
    return {
        themes,
        theme_directory: { names: allNames, builtin: builtinNames, user: userNames },
    };
}

/**
 * Saves a user theme document after rejecting built-in overwrites and stripping
 * server-managed metadata fields.
 * @param {{ handle: string, directories?: object }} owner
 * @param {Record<string, any>} doc
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, name: string, theme: Record<string, any> }>}
 */
export async function saveTheme(owner, doc, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    if (!isPlainRecord(doc) || !doc.name) {
        throw new ThemeValidationError('Expected a theme object with a name.');
    }
    const safeName = assertSafeThemeRepoName(doc.name);
    assertWritable();
    await ensureLegacyThemesMigrated(resolvedOwner.handle, resolvedOwner.directories?.root);
    if (doc.source === 'builtin') {
        throw new ThemeReadOnlyError('Built-in themes are read-only and cannot be overwritten.');
    }
    const repo = getNamedDocRepo();
    const cleanDoc = stripInternalThemeFields(doc);
    await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        withCompositeWorldMutation(getStorageEngine(), resolvedOwner.handle, [], async () => {
            if (isBuiltinThemeName(safeName)) {
                const existingUser = await repo.read(resolvedOwner.handle, 'themes', safeName);
                if (!existingUser.exists) {
                    throw new ThemeReadOnlyError('Built-in themes are read-only and cannot be overwritten.');
                }
            }
            await repo.save(resolvedOwner.handle, 'themes', safeName, cleanDoc);
        }));
    return { ok: true, name: safeName, theme: cleanDoc };
}

/**
 * Merges a shallow patch into an existing user theme document, stripping internal
 * fields and protecting built-in themes from modification.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} name
 * @param {Record<string, any>} patch
 * @param {{ source?: string, syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, theme: Record<string, any> }>}
 */
export async function patchTheme(owner, name, patch, { source = undefined, syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    if (!name || !isPlainRecord(patch)) {
        throw new ThemeValidationError('Expected theme name and patch object.');
    }
    const safeName = assertSafeThemeRepoName(name);
    assertWritable();
    await ensureLegacyThemesMigrated(resolvedOwner.handle, resolvedOwner.directories?.root);
    if (source === 'builtin') {
        throw new ThemeReadOnlyError('Built-in themes are read-only and cannot be modified.');
    }
    const repo = getNamedDocRepo();
    const sanitizedPatch = stripInternalThemeFields(patch);
    delete sanitizedPatch.name;
    const updated = await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        withCompositeWorldMutation(getStorageEngine(), resolvedOwner.handle, [], async () => {
            const readResult = await repo.read(resolvedOwner.handle, 'themes', safeName);
            if (!readResult.exists) {
                if (isBuiltinThemeName(safeName)) {
                    throw new ThemeReadOnlyError('Built-in themes are read-only and cannot be modified.');
                }
                throw new ThemeNotFoundError('Theme not found.');
            }
            if (!readResult.valid || !isPlainRecord(readResult.value)) {
                throw new ThemeValidationError(readResult.detail || 'Theme document is not valid JSON.', {
                    code: 'invalid_resource',
                    status: 422,
                });
            }
            const merged = { ...stripInternalThemeFields(readResult.value) };
            for (const [key, value] of Object.entries(sanitizedPatch)) {
                if (value === null || value === undefined) {
                    delete merged[key];
                } else {
                    merged[key] = value;
                }
            }
            if (typeof merged.name !== 'string' || !merged.name) {
                merged.name = safeName;
            }
            await repo.save(resolvedOwner.handle, 'themes', safeName, merged);
            return merged;
        }));
    return { ok: true, theme: updated };
}

function collectThemeBindingMapOps(ops, basePath, mapObj, oldName, newName) {
    if (!isPlainRecord(mapObj)) {
        return;
    }
    for (const [key, entry] of Object.entries(mapObj)) {
        const entryPath = `${basePath}/${encodeJsonPointerSegment(key)}`;
        if (typeof entry === 'string') {
            if (entry === oldName) {
                ops.push({ op: 'replace', path: entryPath, value: newName });
            }
        } else if (isPlainRecord(entry) && entry.theme === oldName) {
            ops.push({ op: 'replace', path: `${entryPath}/theme`, value: newName });
        }
    }
}

function buildThemeRenameSettingsOps(liveSettings, oldName, newName) {
    if (!isPlainRecord(liveSettings)) {
        return [];
    }
    const ops = [];
    const powerUser = liveSettings.power_user;
    if (isPlainRecord(powerUser)) {
        if (powerUser.theme === oldName) {
            if (powerUser.theme_source !== 'builtin') {
                ops.push({ op: 'replace', path: '/power_user/theme', value: newName });
            }
            if (Object.prototype.hasOwnProperty.call(powerUser, 'theme_source')) {
                ops.push({ op: 'remove', path: '/power_user/theme_source' });
            }
        }

        if (powerUser.ui_theme === oldName) {
            ops.push({ op: 'replace', path: '/power_user/ui_theme', value: newName });
        }
        collectThemeBindingMapOps(ops, '/power_user/char_themes', powerUser.char_themes, oldName, newName);
        collectThemeBindingMapOps(ops, '/power_user/character_themes', powerUser.character_themes, oldName, newName);

        const overrides = powerUser.theme_overrides;
        if (isPlainRecord(overrides)) {
            const hasOldOverride = Object.prototype.hasOwnProperty.call(overrides, oldName);
            const builtinDisambigKey = `builtin:${oldName}`;
            const hasBuiltinDisambig = isBuiltinThemeName(oldName)
                && Object.prototype.hasOwnProperty.call(overrides, builtinDisambigKey);

            if (hasOldOverride) {
                const newPtr = `/power_user/theme_overrides/${encodeJsonPointerSegment(newName)}`;
                const opKind = Object.prototype.hasOwnProperty.call(overrides, newName) ? 'replace' : 'add';
                ops.push({
                    op: opKind,
                    path: newPtr,
                    value: cloneJsonRecord(overrides[oldName]),
                });
                const oldPtr = `/power_user/theme_overrides/${encodeJsonPointerSegment(oldName)}`;
                if (hasBuiltinDisambig) {
                    ops.push({
                        op: 'replace',
                        path: oldPtr,
                        value: cloneJsonRecord(overrides[builtinDisambigKey]),
                    });
                    ops.push({
                        op: 'remove',
                        path: `/power_user/theme_overrides/${encodeJsonPointerSegment(builtinDisambigKey)}`,
                    });
                } else {
                    ops.push({ op: 'remove', path: oldPtr });
                }
            } else if (hasBuiltinDisambig) {
                ops.push({
                    op: 'add',
                    path: `/power_user/theme_overrides/${encodeJsonPointerSegment(oldName)}`,
                    value: cloneJsonRecord(overrides[builtinDisambigKey]),
                });
                ops.push({
                    op: 'remove',
                    path: `/power_user/theme_overrides/${encodeJsonPointerSegment(builtinDisambigKey)}`,
                });
            }
        }
    }

    const extSettings = liveSettings.extension_settings;
    if (isPlainRecord(extSettings)) {
        for (const extKey of ['cthemes', 'char_themes', 'character_themes', 'ui_themes']) {
            const extObj = extSettings[extKey];
            if (!isPlainRecord(extObj)) {
                continue;
            }
            const extPath = `/extension_settings/${encodeJsonPointerSegment(extKey)}`;
            if (extObj.theme === oldName) {
                ops.push({ op: 'replace', path: `${extPath}/theme`, value: newName });
            }
            collectThemeBindingMapOps(ops, extPath, extObj, oldName, newName);
        }
    }

    return ops;
}

/**
 * Atomically renames a user theme, rejecting built-in theme renames and target
 * collisions, while cascading `SettingsRepo` theme selection, overrides, and
 * UI/character theme bindings with LIFO rollback on fault.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ oldName: string, newName: string, source?: string, syncGate?: boolean }} params
 * @returns {Promise<{ ok: true, oldName: string, newName: string, name: string, settingsDelta: { operations: Array<object> } }>}
 */
export async function renameTheme(owner, {
    oldName,
    newName,
    source = undefined,
    syncGate = true,
} = {}) {
    assertWritable();
    const resolvedOwner = resolveOwner(owner);
    if (source === 'builtin') {
        throw new ThemeReadOnlyError('Built-in themes are read-only and cannot be renamed.');
    }
    const safeOldName = assertSafeThemeLookupName(oldName);
    const safeNewName = assertSafeThemeRepoName(newName);

    const { handle } = resolvedOwner;
    await ensureLegacyThemesMigrated(handle, resolvedOwner.directories?.root);

    const repo = getNamedDocRepo();
    const settingsRepo = getSettingsRepo();

    return withOptionalSyncGate(resolvedOwner, syncGate, () =>
        withCompositeWorldMutation(getStorageEngine(), handle, [], async () => {
            const oldRead = await repo.read(handle, 'themes', safeOldName);
            if (!oldRead.exists) {
                if (isBuiltinThemeName(safeOldName)) {
                    throw new ThemeReadOnlyError('Built-in themes are read-only and cannot be renamed.');
                }
                throw new ThemeNotFoundError('Theme not found.', { details: { name: safeOldName } });
            }
            if (!oldRead.valid || !isPlainRecord(oldRead.value)) {
                throw new ThemeValidationError(oldRead.detail || 'Theme document is not valid JSON.', {
                    code: 'invalid_resource',
                    status: 422,
                });
            }

            const canonicalOldName = oldRead.canonical || safeOldName;
            if (canonicalOldName === safeNewName) {
                throw new ThemeValidationError('New theme name must be different from old name.');
            }

            if (isBuiltinThemeName(safeNewName)) {
                throw new ThemeConflictError(`Theme '${safeNewName}' is reserved by a built-in theme.`, {
                    code: 'rename_target_exists',
                    details: { name: safeNewName, source: 'builtin' },
                });
            }
            const targetRead = await repo.read(handle, 'themes', safeNewName);
            if (targetRead.exists) {
                throw new ThemeConflictError(`Target theme '${safeNewName}' already exists.`, {
                    code: 'rename_target_exists',
                    details: { name: safeNewName },
                });
            }

            const nextDoc = {
                ...stripInternalThemeFields(cloneJsonRecord(oldRead.value)),
                name: safeNewName,
            };

            const rollbacks = [];
            let settingsOps = [];
            try {
                await repo.save(handle, 'themes', safeNewName, nextDoc);
                rollbacks.push(() => repo.delete(handle, 'themes', safeNewName));

                const liveSettings = (await settingsRepo.get(handle)) ?? null;
                settingsOps = buildThemeRenameSettingsOps(liveSettings, canonicalOldName, safeNewName);
                if (settingsOps.length > 0) {
                    const prevSettingsSnapshot = cloneJsonRecord(liveSettings);
                    await settingsRepo.patch(handle, settingsOps);
                    rollbacks.push(() => settingsRepo.save(handle, prevSettingsSnapshot));
                }

                await repo.delete(handle, 'themes', canonicalOldName, { strict: true });
            } catch (err) {
                for (let i = rollbacks.length - 1; i >= 0; i--) {
                    try {
                        await rollbacks[i]();
                    } catch (rollbackErr) {
                        console.error('[themes] failed to roll back atomic rename step:', rollbackErr);
                    }
                }
                throw err;
            }

            return {
                ok: true,
                oldName: canonicalOldName,
                newName: safeNewName,
                name: safeNewName,
                settingsDelta: { operations: settingsOps },
            };
        }));
}

/**
 * Deletes a single user theme while protecting read-only built-in themes.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} name
 * @param {{ source?: string, syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, name: string }>}
 */
export async function deleteTheme(owner, name, { source = undefined, syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    if (!name || typeof name !== 'string') {
        throw new ThemeValidationError('Expected a theme name.');
    }
    const safeName = assertSafeThemeRepoName(name);
    assertWritable();
    await ensureLegacyThemesMigrated(resolvedOwner.handle, resolvedOwner.directories?.root);
    if (source === 'builtin') {
        throw new ThemeReadOnlyError('Built-in themes are read-only and cannot be deleted.');
    }
    const repo = getNamedDocRepo();
    try {
        await withOptionalSyncGate(resolvedOwner, syncGate, () =>
            withCompositeWorldMutation(getStorageEngine(), resolvedOwner.handle, [], async () => {
                if (isBuiltinThemeName(safeName)) {
                    const existingUser = await repo.read(resolvedOwner.handle, 'themes', safeName);
                    if (!existingUser.exists) {
                        throw new ThemeReadOnlyError('Built-in themes are read-only and cannot be deleted.');
                    }
                }
                await repo.delete(resolvedOwner.handle, 'themes', safeName, { strict: true });
            }));
    } catch (err) {
        if (err instanceof NotFoundError) {
            throw new ThemeNotFoundError('Theme not found.', { details: { name: safeName } });
        }
        throw err;
    }
    return { ok: true, name: safeName };
}

/**
 * Deletes one or more user themes, removes matching `power_user.theme_overrides`
 * entries, optionally stages undo state in trash, and rolls back on fault.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ names: string[], source?: string, undoable?: boolean, syncGate?: boolean }} params
 */
export async function deleteThemesBatch(owner, {
    names,
    source = undefined,
    undoable = true,
    syncGate = true,
} = {}) {
    assertWritable();
    const resolvedOwner = resolveOwner(owner);
    if (source === 'builtin') {
        throw new ThemeReadOnlyError('Built-in themes are read-only and cannot be deleted.');
    }
    if (!Array.isArray(names)) {
        throw new ThemeValidationError('names must be an array.');
    }
    if (typeof undoable !== 'boolean') {
        throw new ThemeValidationError('undoable must be a boolean.');
    }

    const requestedNames = [];
    const seen = new Set();
    for (const raw of names) {
        const safe = assertSafeThemeLookupName(raw);
        if (!seen.has(safe)) {
            seen.add(safe);
            requestedNames.push(safe);
        }
    }
    if (requestedNames.length === 0) {
        throw new ThemeValidationError('names must be a non-empty array.');
    }

    const { handle } = resolvedOwner;
    await ensureLegacyThemesMigrated(handle, resolvedOwner.directories?.root);

    const repo = getNamedDocRepo();
    const settingsRepo = getSettingsRepo();

    return withOptionalSyncGate(resolvedOwner, syncGate, () =>
        withCompositeWorldMutation(getStorageEngine(), handle, [], async () => {
            const resolvedThemes = [];
            const failed = [];

            for (const name of requestedNames) {
                const readResult = await repo.read(handle, 'themes', name);
                if (!readResult.exists) {
                    if (isBuiltinThemeName(name)) {
                        throw new ThemeReadOnlyError('Built-in themes are read-only and cannot be deleted.');
                    }
                    if (requestedNames.length === 1) {
                        throw new ThemeNotFoundError('Theme not found.', { details: { name } });
                    }
                    failed.push({ name, code: 'not_found', error: 'Theme not found.' });
                    continue;
                }
                if (!readResult.valid || !isPlainRecord(readResult.value)) {
                    if (undoable !== false) {
                        failed.push({
                            name,
                            code: 'invalid_resource',
                            error: readResult.detail || 'Theme document is not valid JSON.',
                        });
                        continue;
                    }
                }
                const doc = readResult.valid && isPlainRecord(readResult.value)
                    ? stripInternalThemeFields(cloneJsonRecord(readResult.value))
                    : null;
                if (doc && (typeof doc.name !== 'string' || !doc.name)) {
                    doc.name = name;
                }
                resolvedThemes.push({ name, doc });
            }

            if (resolvedThemes.length === 0) {
                return {
                    ok: true,
                    undoToken: null,
                    expiresAt: null,
                    deleted: [],
                    failed,
                    settingsDelta: { operations: [] },
                };
            }

            const liveSettings = (await settingsRepo.get(handle)) ?? null;
            const themeOverrides = liveSettings?.power_user?.theme_overrides;
            const settingsOps = [];
            const settingsRollback = [];
            if (isPlainRecord(themeOverrides)) {
                for (const theme of resolvedThemes) {
                    if (Object.prototype.hasOwnProperty.call(themeOverrides, theme.name)) {
                        const pointer = `/power_user/theme_overrides/${encodeJsonPointerSegment(theme.name)}`;
                        settingsOps.push({ op: 'remove', path: pointer });
                        settingsRollback.push({
                            type: 'map_entry',
                            path: '/power_user/theme_overrides',
                            key: theme.name,
                            value: cloneJsonRecord(themeOverrides[theme.name]),
                        });
                    }
                }
            }

            let staged = null;
            if (undoable !== false) {
                staged = await stageTrashEntry(resolvedOwner, {
                    kind: 'theme',
                    repoRecords: resolvedThemes.map((t) => ({
                        kind: 'theme',
                        bucket: 'themes',
                        name: t.name,
                        doc: t.doc,
                    })),
                    settingsRollback,
                    summary: { names: resolvedThemes.map((t) => t.name) },
                });
            }

            const repoRollbacks = [];
            try {
                for (const theme of resolvedThemes) {
                    await repo.delete(handle, 'themes', theme.name, { strict: true });
                    if (theme.doc) {
                        repoRollbacks.push(() => repo.save(handle, 'themes', theme.name, theme.doc));
                    }
                }
                if (settingsOps.length > 0) {
                    const prevSettingsSnapshot = cloneJsonRecord(liveSettings);
                    await settingsRepo.patch(handle, settingsOps);
                    repoRollbacks.push(() => settingsRepo.save(handle, prevSettingsSnapshot));
                }
            } catch (err) {
                for (let i = repoRollbacks.length - 1; i >= 0; i--) {
                    try {
                        await repoRollbacks[i]();
                    } catch (rollbackErr) {
                        console.error('[themes] failed to roll back batch delete step:', rollbackErr);
                    }
                }
                if (staged) {
                    await rollbackStagedTrashEntry(resolvedOwner, staged);
                }
                throw err;
            }

            return {
                ok: true,
                undoToken: staged?.tokenId ?? null,
                expiresAt: staged?.expiresAt ?? null,
                deleted: resolvedThemes.map((t) => t.name),
                failed,
                settingsDelta: { operations: settingsOps },
            };
        }));
}
