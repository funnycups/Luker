import { syncLukerSelect } from './lens-shared/select.js';
import { createIdempotencyHeaders } from './lib/idempotency.js';
import { commitTrashToken, restoreTrashToken } from './lib/trash-client.js';
import { invalidateThemeResourceReads } from './named-resource-read.js';

export const THEME_RENAME_BUTTON_ID = 'ui-preset-rename-button';

function extractSettingsDeltaOperations(settingsDelta) {
    if (Array.isArray(settingsDelta)) {
        return settingsDelta;
    }
    if (Array.isArray(settingsDelta?.operations)) {
        return settingsDelta.operations;
    }
    return [];
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createThemeError(message, { code = 'delete_failed', status = undefined, conflicts = undefined } = {}) {
    const error = new Error(message);
    error.code = code;
    if (status !== undefined) {
        error.status = status;
    }
    if (conflicts !== undefined) {
        error.conflicts = conflicts;
    }
    return error;
}

async function parseErrorResponse(response, fallbackMessage, fallbackCode = 'delete_failed') {
    let payload = null;
    if (typeof response?.text === 'function') {
        try {
            const text = await response.text();
            if (text) {
                try {
                    payload = JSON.parse(text);
                } catch {
                    payload = { error: text };
                }
            }
        } catch {
            // Ignore body read failures and fall back to status-based error.
        }
    } else if (typeof response?.json === 'function') {
        try {
            payload = await response.json();
        } catch {
            payload = null;
        }
    }

    const status = Number(response?.status) || 0;
    const defaultCode = status === 503
        ? 'storage_read_only'
        : status === 403
            ? 'builtin_theme_readonly'
            : status === 409
                ? 'conflict'
                : status === 404
                    ? 'not_found'
                    : status === 400
                        ? 'invalid_args'
                        : fallbackCode;
    const code = typeof payload?.code === 'string' && payload.code
        ? payload.code
        : (payload?.error === 'storage_read_only' ? 'storage_read_only' : defaultCode);
    const message = typeof payload?.message === 'string' && payload.message
        ? payload.message
        : (typeof payload?.error === 'string' && payload.error ? payload.error : fallbackMessage);
    return createThemeError(message, {
        code,
        status: status || undefined,
        conflicts: Array.isArray(payload?.conflicts) ? payload.conflicts : undefined,
    });
}

/**
 * Creates the theme lifecycle controller responsible for listing, inspecting,
 * deleting (active or inactive), batch-deleting, and restoring user themes
 * via `/api/themes/delete-batch` and server trash tokens while keeping
 * overrides, CSS drafts, palette preferences, and collision keys consistent.
 */
export function createThemeLifecycle({
    themeManager,
    powerUser,
    fetchFn = (...args) => fetch(...args),
    getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    flushPendingSettingsSave = async () => {},
    reconcileServerSettingsDelta = () => {},
    invalidateThemeReads = invalidateThemeResourceReads,
    readCssDraft = () => null,
    writeCssDraft = () => {},
    clearCssDraft = () => {},
    clearPendingCssDraft = () => {},
    reconcileActiveDraft = () => {},
    readPalettePref = () => null,
    setPalettePref = () => false,
    cleanupPalettePref = () => false,
    rebindActiveThemeKeys = () => {},
    applyTheme,
    resetToNoTheme,
    renderSelect = () => {},
    saveSettings = () => {},
}) {
    function syncThemeSourceSetting(name, source) {
        const hadPrev = Object.prototype.hasOwnProperty.call(powerUser, 'theme_source');
        const prevValue = powerUser.theme_source;
        if (name && (source === 'user' || source === 'builtin') && themeManager.hasNameCollision(name)) {
            powerUser.theme_source = source;
        } else {
            delete powerUser.theme_source;
        }
        const hasNext = Object.prototype.hasOwnProperty.call(powerUser, 'theme_source');
        return hadPrev !== hasNext || prevValue !== powerUser.theme_source;
    }

    function formatEntry(entry, activeDoc) {
        return {
            name: entry.name,
            source: entry.source,
            builtin: Boolean(entry.builtin),
            key: themeManager.getThemeKey(entry.name, entry.source),
            active: Boolean(activeDoc && activeDoc.name === entry.name && activeDoc.source === entry.source),
        };
    }

    function listThemes() {
        const activeDoc = themeManager.getActiveTheme();
        return themeManager.listThemeEntries().map((entry) => formatEntry(entry, activeDoc));
    }

    function getActiveTheme() {
        const activeDoc = themeManager.getActiveTheme();
        if (!activeDoc || typeof activeDoc.name !== 'string' || !activeDoc.name) {
            return null;
        }
        const source = activeDoc.source === 'builtin' || activeDoc.builtin ? 'builtin' : 'user';
        return {
            name: activeDoc.name,
            source,
            builtin: source === 'builtin',
            key: themeManager.getThemeKey(activeDoc.name, source),
            active: true,
        };
    }

    function captureLocalThemeExtras(names) {
        /** @type {Record<string, { cssDraft: Record<string, any> | null, palettePref: string | null }>} */
        const extras = {};
        for (const name of names) {
            const themeKey = themeManager.getThemeKey(name, 'user');
            const rawDraft = readCssDraft(themeKey);
            const cssDraft = isPlainObject(rawDraft) ? cloneJson(rawDraft) : null;
            const palettePref = readPalettePref(themeKey);
            if (cssDraft || (typeof palettePref === 'string' && palettePref)) {
                extras[name] = {
                    cssDraft,
                    palettePref: typeof palettePref === 'string' && palettePref ? palettePref : null,
                };
            }
        }
        return extras;
    }

    async function applyFallbackThemeAfterDeletion({ deletedName, hadCollision }) {
        const remainingEntries = themeManager.listThemeEntries();
        const nextEntry = (hadCollision && themeManager.hasBuiltinTheme(deletedName))
            ? { name: deletedName, source: 'builtin' }
            : (remainingEntries[0] || null);
        powerUser.theme = nextEntry?.name || '';
        syncThemeSourceSetting(powerUser.theme, nextEntry?.source);
        renderSelect(powerUser.theme, nextEntry?.source);

        let fallbackApplied = false;
        let fallbackError = null;
        if (nextEntry) {
            try {
                fallbackApplied = Boolean(await applyTheme(nextEntry.name, { source: nextEntry.source }));
            } catch (error) {
                fallbackError = error;
                console.error('Failed to apply fallback theme after deletion:', error);
            }
        }

        if (!fallbackApplied && (!powerUser.theme || !themeManager.getActiveTheme())) {
            if (!fallbackError) {
                powerUser.theme = '';
                delete powerUser.theme_source;
                renderSelect('', undefined);
            }
            await resetToNoTheme();
        }

        return { fallbackApplied, fallbackError };
    }

    function syncDeletedThemeLocalState(name, activeBefore) {
        const hadCollision = themeManager.hasNameCollision(name);
        const deletedThemeKey = themeManager.getThemeKey(name, 'user');
        const activeIsCollidingBuiltin = Boolean(
            hadCollision
            && activeBefore
            && activeBefore.source === 'builtin'
            && activeBefore.name === name,
        );

        clearCssDraft(deletedThemeKey);
        clearPendingCssDraft(deletedThemeKey);
        themeManager.removeDeletedTheme(name, 'user');

        let settingsChanged = false;
        if (isPlainObject(powerUser.theme_overrides)) {
            if (Object.prototype.hasOwnProperty.call(powerUser.theme_overrides, deletedThemeKey)) {
                delete powerUser.theme_overrides[deletedThemeKey];
                settingsChanged = true;
            }
            if (hadCollision) {
                const builtinOverrideKey = `builtin:${name}`;
                if (isPlainObject(powerUser.theme_overrides[builtinOverrideKey])) {
                    powerUser.theme_overrides[name] = powerUser.theme_overrides[builtinOverrideKey];
                    delete powerUser.theme_overrides[builtinOverrideKey];
                    settingsChanged = true;
                }
            }
        }

        cleanupPalettePref(
            deletedThemeKey,
            hadCollision ? { migrateFromKey: `builtin:${name}`, migrateToKey: name } : {},
        );

        if (activeIsCollidingBuiltin) {
            if (syncThemeSourceSetting(powerUser.theme, 'builtin')) {
                settingsChanged = true;
            }
            rebindActiveThemeKeys(name);
        }

        return { hadCollision, settingsChanged };
    }

    /**
     * Deletes a single user theme immediately (non-undoable) and synchronizes
     * all client caches, drafts, overrides, and UI state. Inactive deletions
     * never switch or reapply the active theme.
     *
     * @param {string} name User theme name to delete.
     */
    async function deleteUserTheme(name) {
        if (typeof name !== 'string' || !name.trim()) {
            throw createThemeError('Theme name must be a non-empty string.', { code: 'invalid_args', status: 400 });
        }

        if (!themeManager.hasUserTheme(name) && themeManager.hasBuiltinTheme(name)) {
            throw createThemeError(`Built-in theme "${name}" is read-only and cannot be deleted.`, {
                code: 'builtin_theme_readonly',
                status: 403,
            });
        }

        const batch = await deleteUserThemes([name], { undoable: false });
        if (batch.failed.length > 0 && batch.removed.length === 0) {
            throw batch.failed[0].error;
        }
        return {
            deleted: true,
            name,
            wasActive: batch.wasActiveName === name,
            activeTheme: batch.activeTheme,
            fallbackError: batch.fallbackError,
        };
    }

    /**
     * Deletes one or more user themes in a single atomic batch request,
     * staging a server trash entry when `undoable` is not `false` and applying
     * at most one fallback theme switch after the batch completes.
     *
     * @param {string[]} names User theme names to delete.
     * @param {{ undoable?: boolean }} [options]
     */
    async function deleteUserThemes(names, { undoable = true } = {}) {
        const uniqueNames = Array.from(new Set(
            (Array.isArray(names) ? names : [])
                .filter((item) => typeof item === 'string' && item.trim().length > 0),
        ));

        if (uniqueNames.length === 0) {
            return {
                removed: [],
                failed: [],
                undoToken: null,
                expiresAt: null,
                wasActiveName: null,
                fallbackError: null,
                activeTheme: getActiveTheme(),
                localExtrasByName: {},
            };
        }

        const activeBefore = themeManager.getActiveTheme();
        const activeUserName = activeBefore
            ? (activeBefore.source === 'user' ? activeBefore.name : null)
            : (powerUser.theme && powerUser.theme_source !== 'builtin' ? powerUser.theme : null);
        const localExtrasByName = undoable !== false ? captureLocalThemeExtras(uniqueNames) : {};

        const headers = createIdempotencyHeaders(getRequestHeaders());
        await flushPendingSettingsSave();

        const response = await fetchFn('/api/themes/delete-batch', {
            method: 'POST',
            headers,
            body: JSON.stringify({ names: uniqueNames, undoable }),
        });

        if (!response.ok) {
            throw await parseErrorResponse(response, 'Failed to delete theme.');
        }

        const payload = await response.json();
        reconcileServerSettingsDelta(extractSettingsDeltaOperations(payload.settingsDelta));

        const removed = Array.isArray(payload.deleted) ? payload.deleted : [];
        const failed = Array.isArray(payload.failed)
            ? payload.failed.map((item) => ({
                name: item.name,
                error: createThemeError(item.error || `Failed to delete theme "${item.name}".`, {
                    code: item.code || 'delete_failed',
                }),
            }))
            : [];

        const wasActiveName = activeUserName && removed.includes(activeUserName) ? activeUserName : null;
        let hadActiveCollision = false;
        let settingsChanged = false;

        for (const name of removed) {
            const { hadCollision, settingsChanged: itemChanged } = syncDeletedThemeLocalState(name, activeBefore);
            if (itemChanged) {
                settingsChanged = true;
            }
            if (name === wasActiveName) {
                hadActiveCollision = hadCollision;
            }
        }

        let fallbackError = null;
        if (wasActiveName) {
            settingsChanged = true;
            const fallbackResult = await applyFallbackThemeAfterDeletion({
                deletedName: wasActiveName,
                hadCollision: hadActiveCollision,
            });
            fallbackError = fallbackResult.fallbackError;
        } else if (removed.length > 0) {
            const activeAfter = themeManager.getActiveTheme();
            renderSelect(powerUser.theme, activeAfter?.source ?? powerUser.theme_source);
        }

        if (removed.length > 0 && settingsChanged) {
            saveSettings();
        }

        return {
            removed,
            failed,
            undoToken: typeof payload.undoToken === 'string' && payload.undoToken ? payload.undoToken : null,
            expiresAt: typeof payload.expiresAt === 'number' ? payload.expiresAt : null,
            wasActiveName,
            fallbackError,
            activeTheme: getActiveTheme(),
            localExtrasByName,
        };
    }

    /**
     * Restores previously deleted themes from a server trash token, migrating
     * any colliding built-in override keys beforehand so server rollback restores
     * user overrides cleanly without overwriting active built-in overrides.
     *
     * @param {string} tokenId
     * @param {{ deletedNames?: string[], wasActiveName?: string | null, localExtrasByName?: Record<string, { cssDraft?: object | null, palettePref?: string | null }> }} [context]
     */
    async function restoreDeletedThemes(tokenId, { deletedNames = [], wasActiveName = null, localExtrasByName = {} } = {}) {
        const activeBefore = themeManager.getActiveTheme();
        let preCollisionSettingsChanged = false;

        for (const name of deletedNames) {
            if (typeof name !== 'string' || !name) {
                continue;
            }
            const willIntroduceCollision = themeManager.hasBuiltinTheme(name) && !themeManager.hasUserTheme(name);
            if (!willIntroduceCollision) {
                continue;
            }
            const activeIsCollidingBuiltin = Boolean(
                activeBefore && activeBefore.source === 'builtin' && activeBefore.name === name,
            );
            if (isPlainObject(powerUser.theme_overrides) && isPlainObject(powerUser.theme_overrides[name])) {
                powerUser.theme_overrides[`builtin:${name}`] = powerUser.theme_overrides[name];
                delete powerUser.theme_overrides[name];
                preCollisionSettingsChanged = true;
            }
            const existingBuiltinPalette = readPalettePref(name);
            if (existingBuiltinPalette !== null) {
                setPalettePref(`builtin:${name}`, existingBuiltinPalette);
                setPalettePref(name, null);
            }
            if (activeIsCollidingBuiltin) {
                powerUser.theme_source = 'builtin';
                rebindActiveThemeKeys(`builtin:${name}`);
                preCollisionSettingsChanged = true;
            }
        }

        if (preCollisionSettingsChanged) {
            saveSettings();
        }

        await flushPendingSettingsSave();
        const restoreResult = await restoreTrashToken(tokenId, {
            getRequestHeaders,
            fetchImpl: fetchFn,
        });
        reconcileServerSettingsDelta(extractSettingsDeltaOperations(restoreResult.settingsDelta));
        invalidateThemeReads();

        const restoredRecords = Array.isArray(restoreResult.restored?.repoRecords)
            ? restoreResult.restored.repoRecords.filter((rec) => (rec?.kind === 'theme' || rec?.bucket === 'themes') && rec?.name)
            : deletedNames.map((name) => ({ name }));

        const restored = [];
        for (const rec of restoredRecords) {
            const name = rec.name;
            const loaded = await themeManager.ensureThemeLoaded(name, { source: 'user', forceRefresh: true });
            if (loaded) {
                restored.push(name);
            }
            const extras = localExtrasByName?.[name];
            if (extras && isPlainObject(extras)) {
                if (isPlainObject(extras.cssDraft)) {
                    writeCssDraft(name, cloneJson(extras.cssDraft));
                }
                if (typeof extras.palettePref === 'string' && extras.palettePref) {
                    setPalettePref(name, extras.palettePref);
                }
            }
        }

        if (wasActiveName && restored.includes(wasActiveName)) {
            powerUser.theme = wasActiveName;
            syncThemeSourceSetting(wasActiveName, 'user');
            renderSelect(wasActiveName, 'user');
            await applyTheme(wasActiveName, { source: 'user' });
            saveSettings();
        } else if (restored.length > 0) {
            const activeNow = themeManager.getActiveTheme();
            renderSelect(powerUser.theme, activeNow?.source ?? powerUser.theme_source);
        }

        return {
            restored,
            activeTheme: getActiveTheme(),
        };
    }

    /**
     * Atomically renames a user theme via `POST /api/themes/rename`, reconciling
     * server settings deltas and migrating in-memory caches, overrides, CSS
     * drafts, palette preferences, collision keys, and the `#themes` select.
     *
     * @param {string} oldName
     * @param {string} newName
     */
    async function renameUserTheme(oldName, newName) {
        const trimmedOld = typeof oldName === 'string' ? oldName.trim() : '';
        const trimmedNew = typeof newName === 'string' ? newName.trim() : '';
        if (!trimmedOld || !trimmedNew) {
            throw createThemeError('Theme name must be a non-empty string.', { code: 'invalid_args', status: 400 });
        }

        if (!themeManager.hasUserTheme(trimmedOld) && themeManager.hasBuiltinTheme(trimmedOld)) {
            throw createThemeError(`Built-in theme "${trimmedOld}" is read-only and cannot be renamed.`, {
                code: 'builtin_theme_readonly',
                status: 403,
            });
        }

        const activeBefore = themeManager.getActiveTheme();
        const wasActiveUser = activeBefore
            ? (activeBefore.source === 'user' && activeBefore.name === trimmedOld)
            : (powerUser.theme === trimmedOld && powerUser.theme_source !== 'builtin');

        if (trimmedOld === trimmedNew) {
            return {
                renamed: false,
                oldName: trimmedOld,
                newName: trimmedOld,
                name: trimmedOld,
                wasActive: wasActiveUser,
                activeTheme: getActiveTheme(),
            };
        }

        const hadOldCollision = themeManager.hasNameCollision(trimmedOld);
        const oldUserKey = themeManager.getThemeKey(trimmedOld, 'user');
        const cachedBefore = themeManager.getCachedTheme(trimmedOld, 'user');
        const hadSessionThemeDraft = Boolean(wasActiveUser && themeManager.hasUnsavedThemeDraft());
        const sessionDraftSnapshot = hadSessionThemeDraft
            ? themeManager.getThemeDraftSnapshot()
            : null;
        const savedLocalDraft = readCssDraft(oldUserKey);
        const savedPalettePref = readPalettePref(oldUserKey);

        const headers = createIdempotencyHeaders(getRequestHeaders());
        await flushPendingSettingsSave();

        const response = await fetchFn('/api/themes/rename', {
            method: 'POST',
            headers,
            body: JSON.stringify({ oldName: trimmedOld, newName: trimmedNew }),
        });

        if (!response.ok) {
            throw await parseErrorResponse(response, 'Failed to rename theme.', 'rename_failed');
        }

        const payload = await response.json();
        const resolvedNewName = typeof payload?.newName === 'string' && payload.newName
            ? payload.newName
            : (typeof payload?.name === 'string' && payload.name ? payload.name : trimmedNew);

        reconcileServerSettingsDelta(extractSettingsDeltaOperations(payload?.settingsDelta));
        invalidateThemeReads();

        let settingsChanged = false;
        const willIntroduceNewCollision = themeManager.hasBuiltinTheme(resolvedNewName)
            && !themeManager.hasUserTheme(resolvedNewName);
        if (willIntroduceNewCollision) {
            if (isPlainObject(powerUser.theme_overrides) && isPlainObject(powerUser.theme_overrides[resolvedNewName])) {
                powerUser.theme_overrides[`builtin:${resolvedNewName}`] = powerUser.theme_overrides[resolvedNewName];
                delete powerUser.theme_overrides[resolvedNewName];
                settingsChanged = true;
            }
            const existingBuiltinPalette = readPalettePref(resolvedNewName);
            if (existingBuiltinPalette !== null) {
                setPalettePref(`builtin:${resolvedNewName}`, existingBuiltinPalette);
                setPalettePref(resolvedNewName, null);
            }
        }

        clearCssDraft(oldUserKey);
        clearPendingCssDraft(oldUserKey);
        themeManager.removeDeletedTheme(trimmedOld, 'user');

        const baseDoc = isPlainObject(payload?.theme)
            ? payload.theme
            : (cachedBefore ? cloneJson(cachedBefore) : null);
        if (baseDoc) {
            themeManager.registerSavedTheme({ ...baseDoc, name: resolvedNewName });
        } else {
            const loaded = await themeManager.ensureThemeLoaded(resolvedNewName, {
                source: 'user',
                forceRefresh: true,
            });
            if (!loaded) {
                themeManager.registerSavedTheme({ name: resolvedNewName, custom_css: '' });
            }
        }

        const newUserKey = themeManager.getThemeKey(resolvedNewName, 'user');
        if (isPlainObject(savedLocalDraft)) {
            writeCssDraft(newUserKey, cloneJson(savedLocalDraft));
        }

        if (isPlainObject(powerUser.theme_overrides)) {
            if (Object.prototype.hasOwnProperty.call(powerUser.theme_overrides, oldUserKey)) {
                if (!Object.prototype.hasOwnProperty.call(powerUser.theme_overrides, resolvedNewName)) {
                    powerUser.theme_overrides[resolvedNewName] = powerUser.theme_overrides[oldUserKey];
                }
                delete powerUser.theme_overrides[oldUserKey];
                settingsChanged = true;
            }
            if (hadOldCollision) {
                const builtinOldOverrideKey = `builtin:${trimmedOld}`;
                if (isPlainObject(powerUser.theme_overrides[builtinOldOverrideKey])) {
                    powerUser.theme_overrides[trimmedOld] = powerUser.theme_overrides[builtinOldOverrideKey];
                    delete powerUser.theme_overrides[builtinOldOverrideKey];
                    settingsChanged = true;
                }
            }
        }

        cleanupPalettePref(
            oldUserKey,
            hadOldCollision ? { migrateFromKey: `builtin:${trimmedOld}`, migrateToKey: trimmedOld } : {},
        );
        if (typeof savedPalettePref === 'string' && savedPalettePref) {
            setPalettePref(resolvedNewName, savedPalettePref);
        }

        if (wasActiveUser) {
            const nextDoc = themeManager.getCachedTheme(resolvedNewName, 'user')
                || await themeManager.ensureThemeLoaded(resolvedNewName, { source: 'user' });
            if (nextDoc) {
                themeManager.setActiveTheme(nextDoc);
            }
            if (powerUser.theme !== resolvedNewName) {
                powerUser.theme = resolvedNewName;
                settingsChanged = true;
            }
            if (syncThemeSourceSetting(resolvedNewName, 'user')) {
                settingsChanged = true;
            }
            rebindActiveThemeKeys(newUserKey);
            if (hadSessionThemeDraft && sessionDraftSnapshot) {
                themeManager.restoreThemeDraftSnapshot(sessionDraftSnapshot, { notify: true });
            } else if (isPlainObject(savedLocalDraft)) {
                reconcileActiveDraft();
            }
        } else if (activeBefore && activeBefore.source === 'builtin') {
            if (activeBefore.name === trimmedOld || activeBefore.name === resolvedNewName) {
                if (syncThemeSourceSetting(activeBefore.name, 'builtin')) {
                    settingsChanged = true;
                }
                rebindActiveThemeKeys(themeManager.getThemeKey(activeBefore.name, 'builtin'));
            }
        }

        const activeAfter = themeManager.getActiveTheme();
        renderSelect(powerUser.theme, activeAfter?.source ?? powerUser.theme_source);

        const selectEl = typeof document !== 'undefined' ? document.getElementById('themes') : null;
        if (selectEl && 'options' in selectEl) {
            const htmlSelect = /** @type {HTMLSelectElement} */ (selectEl);
            const newOptionValue = themeManager.getThemeKey(resolvedNewName, 'user');
            const matchingOption = Array.from(htmlSelect.options).find((opt) => (
                (opt.dataset?.themeName === trimmedOld && (!opt.dataset?.themeSource || opt.dataset.themeSource === 'user'))
                || opt.value === oldUserKey
            ));
            if (matchingOption) {
                matchingOption.value = newOptionValue;
                if (matchingOption.dataset) {
                    matchingOption.dataset.themeName = resolvedNewName;
                    matchingOption.dataset.themeSource = 'user';
                }
                matchingOption.textContent = themeManager.hasNameCollision(resolvedNewName)
                    ? `${resolvedNewName} (User)`
                    : resolvedNewName;
            }
            if (wasActiveUser) {
                htmlSelect.value = newOptionValue;
            }
            syncLukerSelect(htmlSelect);
        }

        if (settingsChanged) {
            saveSettings();
        }

        return {
            renamed: true,
            oldName: trimmedOld,
            newName: resolvedNewName,
            name: resolvedNewName,
            wasActive: wasActiveUser,
            activeTheme: getActiveTheme(),
        };
    }

    /**
     * Permanently commits (purges) a staged theme trash token.
     *
     * @param {string} tokenId
     */
    async function commitDeletedThemes(tokenId) {
        return await commitTrashToken(tokenId, {
            getRequestHeaders,
            fetchImpl: fetchFn,
        });
    }

    return {
        listThemes,
        getActiveTheme,
        renameUserTheme,
        deleteUserTheme,
        deleteUserThemes,
        restoreDeletedThemes,
        commitDeletedThemes,
    };
}

/**
 * Mounts the user-theme rename button next to the theme action bar idempotently.
 *
 * @param {{ doc?: Document | null, title?: string, onRename?: () => void }} [options]
 * @returns {HTMLElement | null}
 */
export function mountThemeRenameButton({
    doc = typeof document !== 'undefined' ? document : null,
    title = 'Rename',
    onRename,
} = {}) {
    if (!doc || typeof doc.getElementById !== 'function') {
        return null;
    }
    let button = doc.getElementById(THEME_RENAME_BUTTON_ID);
    if (!button) {
        const updateBtn = doc.getElementById('ui-preset-update-button');
        const deleteBtn = doc.getElementById('ui-preset-delete-button');
        const anchor = updateBtn || deleteBtn;
        if (!anchor || !anchor.parentElement) {
            return null;
        }
        button = doc.createElement('div');
        button.id = THEME_RENAME_BUTTON_ID;
        button.className = updateBtn ? 'menu_button margin0' : 'menu_button menu_button_icon margin0';
        button.setAttribute('data-i18n', '[title]Rename');
        button.title = String(title || 'Rename');
        button.setAttribute('aria-label', String(title || 'Rename'));

        const icon = doc.createElement('i');
        icon.className = 'fa-solid fa-pencil';
        button.appendChild(icon);

        anchor.parentElement.insertBefore(button, anchor);
    }

    if (typeof onRename === 'function' && !button.dataset.renameBound) {
        button.dataset.renameBound = 'true';
        button.addEventListener('click', (event) => {
            if (button.hidden || button.classList.contains('disabled') || button.getAttribute('aria-disabled') === 'true') {
                event.preventDefault();
                return;
            }
            onRename();
        });
    }

    return button;
}

/**
 * Synchronizes the hidden/aria-disabled state of the theme rename button.
 *
 * @param {{ editable: boolean, doc?: Document | null }} options
 */
export function syncThemeRenameButtonState({
    editable,
    doc = typeof document !== 'undefined' ? document : null,
}) {
    const button = doc?.getElementById?.(THEME_RENAME_BUTTON_ID);
    if (!button) {
        return;
    }
    const disabled = !editable;
    button.hidden = disabled;
    button.classList.remove('disabled');
    button.setAttribute('aria-disabled', String(disabled));
}

/**
 * Commits a staged theme trash token and surfaces any server/storage error
 * explicitly via `console.error` and `toastr.error` instead of swallowing it.
 *
 * @param {{ commitDeletedThemes: (tokenId: string) => Promise<any> }} lifecycle
 * @param {string} tokenId
 * @param {{ toastrImpl?: { error?: (msg: string) => void }, readOnlyMessage?: string, logger?: { error?: (...args: any[]) => void } }} [options]
 */
export async function commitThemeTrashWithErrorReport(
    lifecycle,
    tokenId,
    {
        toastrImpl = globalThis.toastr,
        readOnlyMessage = 'Storage is currently read-only.',
        logger = console,
    } = {},
) {
    try {
        return await lifecycle.commitDeletedThemes(tokenId);
    } catch (error) {
        logger?.error?.('Failed to commit deleted theme trash token:', error);
        if (toastrImpl && typeof toastrImpl.error === 'function') {
            if (error?.status === 503 || error?.code === 'storage_read_only') {
                toastrImpl.error(readOnlyMessage);
            } else {
                toastrImpl.error(String(error?.message || error));
            }
        }
        return null;
    }
}
