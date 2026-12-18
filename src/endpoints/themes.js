import express from 'express';
import { ConflictError, InvalidArgumentError, NotFoundError, StorageReadOnlyError } from '../storage/errors.js';
import { getNamedDocRepo } from '../storage/index.js';
import { assertSafeRepoName } from '../storage/name-validation.js';
import { sendJsonResource, sendResourceReadError } from '../http-resource-cache.js';
import {
    getBuiltinTheme,
    isBuiltinThemeName,
    listBuiltinThemeNames,
    stripInternalThemeFields,
} from '../themes/builtin-themes.js';
import { ensureLegacyThemesMigrated } from '../themes/theme-migration.js';

export const router = express.Router();

function isForwardedStorageError(error) {
    return error instanceof StorageReadOnlyError
        || error instanceof ConflictError
        || error instanceof NotFoundError;
}

router.get('/list', async (request, response) => {
    try {
        const handle = request.user.profile.handle;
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
        return sendJsonResource(request, response, {
            resource: 'themes:list',
            value: { names, builtin: builtinNames, user: userNames },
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
