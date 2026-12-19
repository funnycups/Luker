import express from 'express';
import { ConflictError, InvalidArgumentError, NotFoundError, StorageReadOnlyError } from '../storage/errors.js';
import { getNamedDocRepo, getSettingsRepo } from '../storage/index.js';
import { assertSafeRepoName } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { rollbackStagedTrashEntry, stageTrashEntry } from '../trash/service.js';
import { TrashConflictError, TrashValidationError } from '../trash/errors.js';
import { sendJsonResource, sendResourceReadError } from '../http-resource-cache.js';
import {
    getBuiltinTheme,
    isBuiltinThemeName,
    listBuiltinThemeNames,
    stripInternalThemeFields,
} from '../themes/builtin-themes.js';
import { ensureLegacyThemesMigrated } from '../themes/theme-migration.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';

export const router = express.Router();

export async function getThemeDirectory(handle) {
    await ensureLegacyThemesMigrated(handle);
    const entries = await getNamedDocRepo().list(handle, 'themes');
    const builtinNames = listBuiltinThemeNames();
    const userNameSet = new Set();
    for (const entry of entries) {
        const name = entry?.key?.name;
        if (typeof name === 'string' && name.length > 0) {
            userNameSet.add(name);
        }
    }
    const userNames = [...userNameSet].sort((a, b) => a.localeCompare(b));
    const names = [...new Set([...builtinNames, ...userNames])].sort((a, b) => a.localeCompare(b));
    return { names, builtin: builtinNames, user: userNames };
}

router.get('/list', async (request, response) => {
    try {
        const value = await getThemeDirectory(request.user.profile.handle);
        return sendJsonResource(request, response, {
            resource: 'themes:list',
            value,
        });
    } catch (error) {
        console.error('Error reading themes directory:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: 'themes:list',
            detail: 'Failed to read the collection directory.',
            status: 500,
        });
    }
});

router.get('/get', async (request, response) => {
    const name = String(request.query?.name || '');
    if (!name) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: 'themes',
            detail: 'Expected a document name.',
            status: 400,
        });
    }
    const rawSource = request.query?.source;
    const source = rawSource === undefined || rawSource === '' ? '' : String(rawSource);
    if (source !== '' && source !== 'builtin' && source !== 'user') {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: `themes:${name}`,
            detail: 'Theme source must be "builtin" or "user".',
            status: 400,
        });
    }
    try {
        if (source === 'builtin') {
            const builtinTheme = getBuiltinTheme(name);
            if (!builtinTheme) {
                return sendResourceReadError(response, {
                    code: 'not_found',
                    resource: `themes:builtin:${name}`,
                    detail: 'Document does not exist.',
                    status: 404,
                });
            }
            return sendJsonResource(request, response, {
                resource: `themes:builtin:${name}`,
                value: builtinTheme,
            });
        }

        const handle = request.user.profile.handle;
        await ensureLegacyThemesMigrated(handle);
        const result = await getNamedDocRepo().read(handle, 'themes', name);
        if (result.exists) {
            if (!result.valid) {
                return sendResourceReadError(response, {
                    code: 'invalid_resource',
                    resource: `themes:${name}`,
                    detail: result.detail || 'Document is not valid JSON.',
                    status: 422,
                });
            }
            const rawDoc = result.value;
            const hasDirtyInternalFields = Boolean(
                rawDoc
                && typeof rawDoc === 'object'
                && !Array.isArray(rawDoc)
                && (
                    Object.prototype.hasOwnProperty.call(rawDoc, 'builtin')
                    || Object.prototype.hasOwnProperty.call(rawDoc, 'builtin_stylesheet')
                    || Object.prototype.hasOwnProperty.call(rawDoc, 'source')
                    || Object.prototype.hasOwnProperty.call(rawDoc, '_summary')
                ),
            );
            const responseValue = hasDirtyInternalFields ? stripInternalThemeFields(rawDoc) : rawDoc;
            return sendJsonResource(request, response, {
                resource: `themes:${name}`,
                value: responseValue,
                cacheEntry: hasDirtyInternalFields ? null : result.cacheEntry,
            });
        }

        if (source === '') {
            const builtinTheme = getBuiltinTheme(name);
            if (builtinTheme) {
                return sendJsonResource(request, response, {
                    resource: `themes:builtin:${name}`,
                    value: builtinTheme,
                });
            }
        }

        return sendResourceReadError(response, {
            code: 'not_found',
            resource: `themes:${name}`,
            detail: 'Document does not exist.',
            status: 404,
        });
    } catch (error) {
        console.error('Error reading themes document:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: `themes:${name}`,
            detail: 'Failed to read the document.',
            status: 500,
        });
    }
});

router.post('/save', async (request, response, next) => {
    if (!request.body || !request.body.name) return response.sendStatus(400);
    let safeName;
    try {
        safeName = assertSafeRepoName(request.body.name);
    } catch (err) {
        if (err instanceof InvalidArgumentError) {
            return response.status(400).send({ error: err.message });
        }
        throw err;
    }
    try {
        const handle = request.user.profile.handle;
        await ensureLegacyThemesMigrated(handle);
        if (request.body.source === 'builtin') {
            return response.status(403).send({
                error: 'Built-in themes are read-only and cannot be overwritten.',
                code: 'builtin_theme_readonly',
            });
        }
        const repo = getNamedDocRepo();
        if (isBuiltinThemeName(safeName)) {
            const existingUser = await repo.read(handle, 'themes', safeName);
            if (!existingUser.exists) {
                return response.status(403).send({
                    error: 'Built-in themes are read-only and cannot be overwritten.',
                    code: 'builtin_theme_readonly',
                });
            }
        }
        const doc = stripInternalThemeFields(request.body);
        await repo.save(handle, 'themes', safeName, doc);
        return response.sendStatus(200);
    } catch (err) {
        if (isForwardedStorageError(err)) {
            return next(err);
        }
        console.error('Error saving theme:', err);
        return response.sendStatus(500);
    }
});

router.post('/patch', async (request, response, next) => {
    const rawName = request.body?.name;
    const patch = request.body?.patch;
    if (!rawName || !patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return response.status(400).send({ error: 'Expected theme name and patch object.' });
    }
    let safeName;
    try {
        safeName = assertSafeRepoName(rawName);
    } catch (err) {
        if (err instanceof InvalidArgumentError) {
            return response.status(400).send({ error: err.message });
        }
        throw err;
    }
    try {
        const handle = request.user.profile.handle;
        await ensureLegacyThemesMigrated(handle);
        if (request.body?.source === 'builtin') {
            return response.status(403).send({
                error: 'Built-in themes are read-only and cannot be modified.',
                code: 'builtin_theme_readonly',
            });
        }
        const repo = getNamedDocRepo();
        const readResult = await repo.read(handle, 'themes', safeName);
        if (!readResult.exists) {
            if (isBuiltinThemeName(safeName)) {
                return response.status(403).send({
                    error: 'Built-in themes are read-only and cannot be modified.',
                    code: 'builtin_theme_readonly',
                });
            }
            return response.status(404).send({ error: 'Theme not found.', code: 'not_found' });
        }
        if (!readResult.valid || !readResult.value || typeof readResult.value !== 'object' || Array.isArray(readResult.value)) {
            return response.status(422).send({
                error: readResult.detail || 'Theme document is not valid JSON.',
                code: 'invalid_resource',
            });
        }
        const existing = readResult.value;
        const sanitizedPatch = stripInternalThemeFields(patch);
        delete sanitizedPatch.name;
        const updated = { ...stripInternalThemeFields(existing) };
        for (const [key, value] of Object.entries(sanitizedPatch)) {
            if (value === null || value === undefined) {
                delete updated[key];
            } else {
                updated[key] = value;
            }
        }
        if (typeof updated.name !== 'string' || !updated.name) {
            updated.name = safeName;
        }
        await repo.save(handle, 'themes', safeName, updated);
        return response.status(200).send({ ok: true, theme: updated });
    } catch (err) {
        if (isForwardedStorageError(err)) {
            return next(err);
        }
        console.error('Error patching theme:', err);
        return response.sendStatus(500);
    }
});

router.post('/delete', async (request, response, next) => {
    if (!request.body || !request.body.name) return response.sendStatus(400);
    let safeName;
    try {
        safeName = assertSafeRepoName(request.body.name);
    } catch (err) {
        if (err instanceof InvalidArgumentError) {
            return response.status(400).send({ error: err.message });
        }
        throw err;
    }
    try {
        const handle = request.user.profile.handle;
        await ensureLegacyThemesMigrated(handle);
        if (request.body.source === 'builtin') {
            return response.status(403).send({
                error: 'Built-in themes are read-only and cannot be deleted.',
                code: 'builtin_theme_readonly',
            });
        }
        const repo = getNamedDocRepo();
        if (isBuiltinThemeName(safeName)) {
            const existingUser = await repo.read(handle, 'themes', safeName);
            if (!existingUser.exists) {
                return response.status(403).send({
                    error: 'Built-in themes are read-only and cannot be deleted.',
                    code: 'builtin_theme_readonly',
                });
            }
        }
        await repo.delete(handle, 'themes', safeName, { strict: true });
        return response.sendStatus(200);
    } catch (err) {
        if (err instanceof NotFoundError) {
            console.error('Theme file not found:', safeName);
            return response.sendStatus(404);
        }
        if (isForwardedStorageError(err)) {
            return next(err);
        }
        console.error('Error deleting theme:', err);
        return response.sendStatus(500);
    }
});

function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJsonRecord(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function encodeJsonPointerSegment(segment) {
    return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

function assertSafeThemeLookupName(raw) {
    if (typeof raw !== 'string') {
        throw new InvalidArgumentError('Each theme name must be a non-empty string.');
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\\x00]/.test(trimmed)) {
        throw new InvalidArgumentError('Invalid theme name.');
    }
    return trimmed;
}

router.post('/delete-batch', async (request, response) => {
    try {
        assertWritable();
        const body = request.body;
        if (!isPlainRecord(body)) {
            return response.status(400).send({ error: 'Request body must be a JSON object.' });
        }
        if (body.source === 'builtin') {
            return response.status(403).send({
                error: 'Built-in themes are read-only and cannot be deleted.',
                code: 'builtin_theme_readonly',
            });
        }
        if (!Array.isArray(body.names)) {
            return response.status(400).send({ error: 'names must be an array.' });
        }
        const undoable = body.undoable === undefined ? true : body.undoable;
        if (typeof undoable !== 'boolean') {
            return response.status(400).send({ error: 'undoable must be a boolean.' });
        }

        const requestedNames = [];
        const seen = new Set();
        for (const raw of body.names) {
            const safe = assertSafeThemeLookupName(raw);
            if (!seen.has(safe)) {
                seen.add(safe);
                requestedNames.push(safe);
            }
        }
        if (requestedNames.length === 0) {
            return response.status(400).send({ error: 'names must be a non-empty array.' });
        }

        const owner = {
            handle: request.user.profile.handle,
            directories: request.user.directories,
        };
        const handle = owner.handle;
        await ensureLegacyThemesMigrated(handle);

        const repo = getNamedDocRepo();
        const settingsRepo = getSettingsRepo();

        const resolvedThemes = [];
        const failed = [];

        for (const name of requestedNames) {
            const readResult = await repo.read(handle, 'themes', name);
            if (!readResult.exists) {
                if (isBuiltinThemeName(name)) {
                    return response.status(403).send({
                        error: 'Built-in themes are read-only and cannot be deleted.',
                        code: 'builtin_theme_readonly',
                    });
                }
                if (requestedNames.length === 1) {
                    return response.status(404).send({ error: 'Theme not found.', code: 'not_found' });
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
            return response.send({
                ok: true,
                undoToken: null,
                expiresAt: null,
                deleted: [],
                failed,
                settingsDelta: { operations: [] },
            });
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
            staged = await stageTrashEntry(owner, {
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
                await rollbackStagedTrashEntry(owner, staged);
            }
            throw err;
        }

        return response.send({
            ok: true,
            undoToken: staged?.tokenId ?? null,
            expiresAt: staged?.expiresAt ?? null,
            deleted: resolvedThemes.map((t) => t.name),
            failed,
            settingsDelta: { operations: settingsOps },
        });
    } catch (err) {
        if (err instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: err.message });
        }
        if (err instanceof TrashConflictError) {
            return response.status(409).send({
                code: err.code || 'restore_collision',
                conflicts: err.details?.conflicts,
                error: err.message,
            });
        }
        if (err instanceof InvalidArgumentError || err instanceof TrashValidationError) {
            return response.status(400).send({ code: 'invalid_args', error: err.message });
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details, error: err.message });
        }
        console.error('Error batch deleting themes:', err);
        return response.sendStatus(500);
    }
});
