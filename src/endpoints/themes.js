import express from 'express';

import { sendJsonResource, sendResourceReadError } from '../http-resource-cache.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { ConflictError, StorageReadOnlyError } from '../storage/errors.js';
import { isPlainRecord } from '../storage/json-utils.js';
import { isGatedPath } from '../sync/in-progress-gate.js';
import {
    ThemeConflictError,
    ThemeDomainError,
    ThemeNotFoundError,
    ThemeReadOnlyError,
    ThemeValidationError,
} from '../themes/errors.js';
import {
    deleteTheme,
    deleteThemesBatch,
    getTheme,
    getThemeDirectory as getThemeDirectoryForOwner,
    renameTheme,
    saveTheme,
    patchTheme,
} from '../themes/service.js';
import { TrashConflictError, TrashValidationError } from '../trash/errors.js';

export const router = express.Router();

function ownerFromRequest(request) {
    return {
        handle: request.user.profile.handle,
        directories: request.user.directories,
    };
}

export async function getThemeDirectory(handle) {
    return getThemeDirectoryForOwner({ handle });
}

router.get('/list', async (request, response) => {
    try {
        const value = await getThemeDirectoryForOwner(ownerFromRequest(request));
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
    try {
        const result = await getTheme(ownerFromRequest(request), name, {
            source,
            includeEnvelope: true,
        });
        if (!result.exists) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: result.resource,
                detail: 'Document does not exist.',
                status: 404,
            });
        }
        if (!result.valid) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: result.resource,
                detail: result.detail || 'Document is not valid JSON.',
                status: 422,
            });
        }
        return sendJsonResource(request, response, {
            resource: result.resource,
            value: result.value,
            cacheEntry: result.cacheEntry,
        });
    } catch (error) {
        if (error instanceof ThemeValidationError) {
            return sendResourceReadError(response, {
                code: error.code || 'invalid_args',
                resource: `themes:${name}`,
                detail: error.message,
                status: error.status || 400,
            });
        }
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
    try {
        await saveTheme(ownerFromRequest(request), request.body, { syncGate: false });
        return response.sendStatus(200);
    } catch (err) {
        if (err instanceof ThemeReadOnlyError) {
            return response.status(403).send({ error: err.message, code: err.code });
        }
        if (err instanceof ThemeValidationError) {
            return response.status(err.status || 400).send({ error: err.message });
        }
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
    try {
        const result = await patchTheme(ownerFromRequest(request), rawName, patch, {
            source: request.body?.source,
            syncGate: false,
        });
        return response.status(200).send(result);
    } catch (err) {
        if (err instanceof ThemeReadOnlyError) {
            return response.status(403).send({ error: err.message, code: err.code });
        }
        if (err instanceof ThemeNotFoundError) {
            return response.status(404).send({ error: err.message, code: err.code });
        }
        if (err instanceof ThemeValidationError) {
            return response.status(err.status || 400).send({
                error: err.message,
                ...(err.code === 'invalid_resource' ? { code: err.code } : {}),
            });
        }
        if (isForwardedStorageError(err)) {
            return next(err);
        }
        console.error('Error patching theme:', err);
        return response.sendStatus(500);
    }
});

function shouldGateThemeRoute(request) {
    const reqPath = request.originalUrl
        ? String(request.originalUrl).split('?')[0]
        : `${request.baseUrl || ''}${request.path || ''}`;
    return !isGatedPath(reqPath);
}

router.post('/rename', async (request, response, next) => {
    try {
        if (!isPlainRecord(request.body)) {
            return response.status(400).send({ error: 'Request body must be a JSON object.' });
        }
        const result = await renameTheme(ownerFromRequest(request), {
            oldName: request.body.oldName,
            newName: request.body.newName,
            source: request.body.source,
            syncGate: shouldGateThemeRoute(request),
        });
        return response.status(200).send(result);
    } catch (err) {
        if (err instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: err.message });
        }
        if (err instanceof ThemeReadOnlyError) {
            return response.status(403).send({ error: err.message, code: err.code });
        }
        if (err instanceof ThemeNotFoundError) {
            return response.status(404).send({ error: err.message, code: err.code });
        }
        if (err instanceof ThemeConflictError || err instanceof ConflictError) {
            return response.status(409).send({
                code: err.code || 'rename_target_exists',
                ...(err.details !== undefined ? { details: err.details } : {}),
                error: err.message,
            });
        }
        if (err instanceof ThemeValidationError) {
            return response.status(err.status || 400).send({
                code: err.code || 'invalid_args',
                error: err.message,
            });
        }
        if (isForwardedStorageError(err)) {
            return next(err);
        }
        console.error('Error renaming theme:', err);
        return response.sendStatus(500);
    }
});

router.post('/delete', async (request, response, next) => {
    if (!request.body || !request.body.name) return response.sendStatus(400);
    try {
        await deleteTheme(ownerFromRequest(request), request.body.name, {
            source: request.body.source,
            syncGate: false,
        });
        return response.sendStatus(200);
    } catch (err) {
        if (err instanceof ThemeReadOnlyError) {
            return response.status(403).send({ error: err.message, code: err.code });
        }
        if (err instanceof ThemeNotFoundError) {
            console.error('Theme file not found:', request.body.name);
            return response.sendStatus(404);
        }
        if (err instanceof ThemeValidationError) {
            return response.status(err.status || 400).send({ error: err.message });
        }
        if (isForwardedStorageError(err)) {
            return next(err);
        }
        console.error('Error deleting theme:', err);
        return response.sendStatus(500);
    }
});

router.post('/delete-batch', async (request, response) => {
    try {
        if (!isPlainRecord(request.body)) {
            return response.status(400).send({ error: 'Request body must be a JSON object.' });
        }
        const result = await deleteThemesBatch(ownerFromRequest(request), {
            names: request.body.names,
            source: request.body.source,
            undoable: request.body.undoable,
            syncGate: false,
        });
        return response.send(result);
    } catch (err) {
        if (err instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: err.message });
        }
        if (err instanceof ThemeReadOnlyError) {
            return response.status(403).send({ error: err.message, code: err.code });
        }
        if (err instanceof ThemeNotFoundError) {
            return response.status(404).send({ error: err.message, code: err.code });
        }
        if (err instanceof ThemeValidationError || err instanceof TrashValidationError) {
            return response.status(err.status || 400).send({
                code: err.code || 'invalid_args',
                error: err.message,
            });
        }
        if (err instanceof TrashConflictError) {
            return response.status(409).send({
                code: err.code || 'restore_collision',
                conflicts: err.details?.conflicts,
                error: err.message,
            });
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details, error: err.message });
        }
        if (err instanceof ThemeDomainError && err.status && err.code) {
            return response.status(err.status).send({ error: err.message, code: err.code });
        }
        console.error('Error batch deleting themes:', err);
        return response.sendStatus(500);
    }
});
