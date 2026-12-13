import { stripInternalThemeFieldsClient } from './theme-manager.js';

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createThemeError(message, { code = 'delete_failed', status = undefined } = {}) {
    const error = new Error(message);
    error.code = code;
    if (status !== undefined) {
        error.status = status;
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
    const defaultCode = status === 403
        ? 'builtin_theme_readonly'
        : status === 404
            ? 'not_found'
            : status === 400
                ? 'invalid_args'
                : 'delete_failed';
    const code = typeof payload?.code === 'string' && payload.code ? payload.code : defaultCode;
    const message = typeof payload?.error === 'string' && payload.error ? payload.error : fallbackMessage;
    return createThemeError(message, { code, status: status || undefined });
}

/**
 * Creates the theme lifecycle controller responsible for listing, inspecting,
 * deleting (active or inactive), batch-deleting, and restoring user themes
 * while keeping overrides, CSS drafts, palette preferences, and collision keys
 * consistent.
 */
export function createThemeLifecycle({
    themeManager,
    powerUser,
    fetchFn = (...args) => fetch(...args),
    getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    persistTheme,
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

    async function captureUserThemeSnapshot(name) {
        let doc = null;
        try {
            const loaded = await themeManager.ensureThemeLoaded(name, { source: 'user' });
            if (isPlainObject(loaded)) {
                doc = stripInternalThemeFieldsClient(cloneJson(loaded));
                doc.name = name;
            }
        } catch (error) {
            console.warn(`Could not hydrate theme "${name}" before delete`, error);
        }

        const themeKey = themeManager.getThemeKey(name, 'user');
        const override = isPlainObject(powerUser.theme_overrides?.[themeKey])
            ? cloneJson(powerUser.theme_overrides[themeKey])
            : null;
        const rawDraft = readCssDraft(themeKey);
        const cssDraft = isPlainObject(rawDraft) ? cloneJson(rawDraft) : null;
        const palettePref = readPalettePref(themeKey);
        const activeDoc = themeManager.getActiveTheme();
        const wasActive = activeDoc
            ? (activeDoc.source === 'user' && activeDoc.name === name)
            : (powerUser.theme === name && powerUser.theme_source !== 'builtin');

        return {
            name,
            doc,
            override,
            cssDraft,
            palettePref: typeof palettePref === 'string' ? palettePref : null,
            wasActive,
        };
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

    async function deleteUserThemeInternal(
        name,
        {
            saveSettings: shouldSaveSettings = true,
            deferActiveFallback = false,
            render = true,
        } = {},
    ) {
        if (typeof name !== 'string' || !name.trim()) {
            throw createThemeError('Theme name must be a non-empty string.', { code: 'invalid_args', status: 400 });
        }

        if (!themeManager.hasUserTheme(name) && themeManager.hasBuiltinTheme(name)) {
            throw createThemeError(`Built-in theme "${name}" is read-only and cannot be deleted.`, {
                code: 'builtin_theme_readonly',
                status: 403,
            });
        }

        const activeBefore = themeManager.getActiveTheme();
        const wasActive = activeBefore
            ? (activeBefore.source === 'user' && activeBefore.name === name)
            : (powerUser.theme === name && powerUser.theme_source !== 'builtin');
        const hadCollision = themeManager.hasNameCollision(name);
        const deletedThemeKey = themeManager.getThemeKey(name, 'user');
        const activeIsCollidingBuiltin = Boolean(
            hadCollision
            && activeBefore
            && activeBefore.source === 'builtin'
            && activeBefore.name === name,
        );

        const response = await fetchFn('/api/themes/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ name, source: 'user' }),
        });

        if (!response.ok) {
            throw await parseErrorResponse(response, `Failed to delete theme "${name}".`);
        }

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

        let fallbackError = null;
        if (wasActive) {
            settingsChanged = true;
            if (!deferActiveFallback) {
                const fallbackResult = await applyFallbackThemeAfterDeletion({
                    deletedName: name,
                    hadCollision,
                });
                fallbackError = fallbackResult.fallbackError;
            }
        } else {
            if (activeIsCollidingBuiltin) {
                if (syncThemeSourceSetting(powerUser.theme, 'builtin')) {
                    settingsChanged = true;
                }
                rebindActiveThemeKeys(name);
            }
            if (render) {
                renderSelect(powerUser.theme, activeBefore?.source ?? powerUser.theme_source);
            }
        }

        if (shouldSaveSettings && settingsChanged) {
            saveSettings();
        }

        return {
            result: {
                deleted: true,
                name,
                wasActive,
                activeTheme: getActiveTheme(),
                fallbackError,
            },
            hadCollision,
        };
    }

    /**
     * Deletes a user theme by name and synchronizes all client caches, drafts,
     * overrides, and UI state. Inactive deletions never switch or reapply the
     * active theme.
     *
     * @param {string} name User theme name to delete.
     */
    async function deleteUserTheme(name) {
        const { result } = await deleteUserThemeInternal(name);
        return result;
    }

    /**
     * Deletes multiple user themes sequentially, capturing snapshots for merged
     * undo, isolating per-item failures, and applying at most one fallback
     * theme switch after the entire batch completes.
     *
     * @param {string[]} names User theme names to delete.
     */
    async function deleteUserThemes(names) {
        const uniqueNames = Array.from(new Set(
            (Array.isArray(names) ? names : [])
                .filter((item) => typeof item === 'string' && item.trim().length > 0),
        ));

        const removed = [];
        const failed = [];
        let deletedActiveInfo = null;

        for (const name of uniqueNames) {
            const snapshot = await captureUserThemeSnapshot(name);
            try {
                const { result, hadCollision } = await deleteUserThemeInternal(name, {
                    saveSettings: false,
                    deferActiveFallback: true,
                    render: false,
                });
                removed.push(snapshot);
                if (result.wasActive) {
                    deletedActiveInfo = {
                        deletedName: name,
                        hadCollision,
                    };
                }
            } catch (error) {
                failed.push({ name, error });
            }
        }

        let fallbackError = null;
        if (deletedActiveInfo) {
            const fallbackResult = await applyFallbackThemeAfterDeletion(deletedActiveInfo);
            fallbackError = fallbackResult.fallbackError;
        } else if (removed.length > 0) {
            const activeAfter = themeManager.getActiveTheme();
            renderSelect(powerUser.theme, activeAfter?.source ?? powerUser.theme_source);
        }

        if (removed.length > 0) {
            saveSettings();
        }

        return {
            removed,
            failed,
            fallbackError,
            activeTheme: getActiveTheme(),
        };
    }

    /**
     * Restores previously deleted theme snapshots (used by Undo).
     * Preserves the currently active theme unless one of the restored snapshots
     * was active at the time of deletion.
     *
     * @param {Array<{ name: string, doc: Record<string, any> | null, override: Record<string, any> | null, cssDraft: Record<string, any> | null, palettePref: string | null, wasActive: boolean }>} snapshots
     */
    async function restoreDeletedThemeSnapshots(snapshots) {
        const list = Array.isArray(snapshots) ? snapshots : [];
        const restored = [];
        let activeToReapply = null;

        for (const snapshot of list) {
            if (!snapshot || !isPlainObject(snapshot.doc) || typeof snapshot.name !== 'string' || !snapshot.name) {
                continue;
            }
            const name = snapshot.name;
            const willIntroduceCollision = themeManager.hasBuiltinTheme(name) && !themeManager.hasUserTheme(name);
            const activeBefore = themeManager.getActiveTheme();
            const activeIsCollidingBuiltin = Boolean(
                willIntroduceCollision
                && activeBefore
                && activeBefore.source === 'builtin'
                && activeBefore.name === name,
            );

            await persistTheme(name, cloneJson(snapshot.doc));

            if (willIntroduceCollision) {
                if (isPlainObject(powerUser.theme_overrides) && isPlainObject(powerUser.theme_overrides[name])) {
                    powerUser.theme_overrides[`builtin:${name}`] = powerUser.theme_overrides[name];
                    delete powerUser.theme_overrides[name];
                }
                const existingBuiltinPalette = readPalettePref(name);
                if (existingBuiltinPalette !== null) {
                    setPalettePref(`builtin:${name}`, existingBuiltinPalette);
                    setPalettePref(name, null);
                }
                if (activeIsCollidingBuiltin) {
                    syncThemeSourceSetting(name, 'builtin');
                    rebindActiveThemeKeys(`builtin:${name}`);
                }
            }

            if (isPlainObject(snapshot.override)) {
                if (!isPlainObject(powerUser.theme_overrides)) {
                    powerUser.theme_overrides = {};
                }
                powerUser.theme_overrides[name] = cloneJson(snapshot.override);
            }
            if (isPlainObject(snapshot.cssDraft)) {
                writeCssDraft(name, cloneJson(snapshot.cssDraft));
            }
            if (typeof snapshot.palettePref === 'string' && snapshot.palettePref) {
                setPalettePref(name, snapshot.palettePref);
            }

            restored.push(name);
            if (snapshot.wasActive) {
                activeToReapply = name;
            }
        }

        if (activeToReapply) {
            powerUser.theme = activeToReapply;
            syncThemeSourceSetting(activeToReapply, 'user');
            renderSelect(activeToReapply, 'user');
            await applyTheme(activeToReapply, { source: 'user' });
        } else if (restored.length > 0) {
            const activeNow = themeManager.getActiveTheme();
            renderSelect(powerUser.theme, activeNow?.source ?? powerUser.theme_source);
        }

        if (restored.length > 0) {
            saveSettings();
        }

        return {
            restored,
            activeTheme: getActiveTheme(),
        };
    }

    return {
        listThemes,
        getActiveTheme,
        captureUserThemeSnapshot,
        deleteUserTheme,
        deleteUserThemes,
        restoreDeletedThemeSnapshots,
    };
}
