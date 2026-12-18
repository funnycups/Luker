import { createIdempotencyHeaders } from './lib/idempotency.js';
import { commitTrashToken, restoreTrashToken } from './lib/trash-client.js';
import { invalidateThemeResourceReads } from './named-resource-read.js';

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

async function parseErrorResponse(response, fallbackMessage) {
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
            : status === 404
                ? 'not_found'
                : status === 400
                    ? 'invalid_args'
                    : 'delete_failed';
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
        reconcileServerSettingsDelta(payload.settingsDelta?.operations || []);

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
        reconcileServerSettingsDelta(restoreResult.settingsDelta?.operations || []);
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
        deleteUserTheme,
        deleteUserThemes,
        restoreDeletedThemes,
        commitDeletedThemes,
    };
}
