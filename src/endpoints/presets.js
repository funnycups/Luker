import express from 'express';

import { sendJsonResource, sendResourceReadError } from '../http-resource-cache.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { PresetDomainError, PresetNotFoundError, PresetValidationError } from '../presets/errors.js';
import {
    deleteAllPresetStates,
    deletePreset,
    deletePresetState,
    deletePresetsBatch,
    getDefaultPreset,
    getPreset,
    getPresetEnvelope,
    getPresetExtension,
    getPresetState,
    listPresets,
    listPresetStateNamespaces,
    patchPreset,
    patchPresetState,
    renamePreset,
    renamePresetStates,
    restoreDefaultPreset,
    savePreset,
} from '../presets/service.js';
import { ConflictError, StorageReadOnlyError, UnreadableResourceError } from '../storage/errors.js';
import { isPlainRecord } from '../storage/json-utils.js';
import { TrashConflictError, TrashValidationError } from '../trash/errors.js';
import { createImportUrlHandler } from './preset-url-import.js';

export const router = express.Router();

function ownerFromRequest(request) {
    return {
        handle: request.user.profile.handle,
        directories: request.user.directories,
    };
}

function sendPresetLifecycleError(response, error, logLabel) {
    if (error instanceof StorageReadOnlyError) {
        return response.status(503).send({ error: 'storage_read_only', message: error.message });
    }
    if (error instanceof PresetDomainError) {
        return response.status(error.status || 400).send({
            code: error.code,
            ...(error.details !== undefined ? { details: error.details } : {}),
            error: error.message,
        });
    }
    if (error instanceof ConflictError) {
        return response.status(409).send({ code: error.code, details: error.details, error: error.message });
    }
    if (error instanceof TrashConflictError) {
        return response.status(409).send({
            code: error.code || 'restore_collision',
            conflicts: error.details?.conflicts,
            error: error.message,
        });
    }
    if (error instanceof TrashValidationError) {
        return response.status(400).send({ code: 'invalid_args', error: error.message });
    }
    if (error?.statusCode && error?.code) {
        return response.status(error.statusCode).send({ code: error.code, error: error.message });
    }
    console.error(logLabel, error);
    return response.status(500).send({ error: 'Internal server error.' });
}

function assertMatchingQueryAccount(request, response, resource) {
    const authenticated = String(request.user?.profile?.handle || '');
    const requested = String(request.query?.account || '');
    if (!authenticated || requested !== authenticated) {
        sendResourceReadError(response, {
            code: 'forbidden',
            resource,
            detail: 'Resource account does not match the authenticated account.',
            status: 403,
        });
        return false;
    }
    return true;
}

router.get('/list', async function (request, response) {
    const apiId = String(request.query?.apiId || '');
    try {
        const value = await listPresets(ownerFromRequest(request), apiId);
        return sendJsonResource(request, response, {
            resource: `preset-list:${apiId}`,
            value,
        });
    } catch (error) {
        if (error instanceof PresetValidationError) {
            return sendResourceReadError(response, {
                code: error.code || 'invalid_args',
                resource: `preset-list:${apiId}`,
                detail: error.message,
                status: error.status || 400,
            });
        }
        console.error('Error reading preset directory:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: `preset-list:${apiId}`,
            detail: 'Failed to read the preset directory.',
            status: 500,
        });
    }
});

router.get('/get', async function (request, response) {
    const apiId = String(request.query?.apiId || '');
    const name = String(request.query?.name || '');
    const resource = `preset:${apiId}:${name}`;
    try {
        const result = await getPreset(ownerFromRequest(request), apiId, name, { includeEnvelope: true });
        if (!result.exists) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: result.resource,
                detail: 'Preset does not exist.',
                status: 404,
            });
        }
        if (!result.valid) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: result.resource,
                detail: result.detail || 'Preset document is not valid JSON.',
                status: 422,
            });
        }
        return sendJsonResource(request, response, {
            resource: result.resource,
            value: result.value,
            cacheEntry: result.cacheEntry,
        });
    } catch (error) {
        if (error instanceof PresetValidationError) {
            return sendResourceReadError(response, {
                code: error.code || 'invalid_args',
                resource,
                detail: error.message,
                status: error.status || 400,
            });
        }
        console.error('Error reading preset:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource,
            detail: 'Failed to read the preset.',
            status: 500,
        });
    }
});

router.get('/envelope', async function (request, response) {
    const apiId = String(request.query?.apiId || '');
    const name = String(request.query?.name || '');
    const resource = `preset-envelope:${apiId}:${name}`;
    if (!apiId || !name) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource,
            detail: 'Expected an API id and preset name.',
            status: 400,
        });
    }
    if (!assertMatchingQueryAccount(request, response, resource)) {
        return;
    }
    try {
        const read = await getPresetEnvelope(ownerFromRequest(request), apiId, name, { includeEnvelope: true });
        if (!read.exists) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: read.resource,
                detail: 'Preset does not exist.',
                status: 404,
            });
        }
        if (!read.valid) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: read.resource,
                detail: read.detail || 'Preset document is not valid JSON.',
                status: 422,
            });
        }
        return sendJsonResource(request, response, {
            resource: read.resource,
            value: read.value,
            cacheEntry: read.cacheEntry,
            retainText: false,
        });
    } catch (error) {
        if (error instanceof PresetValidationError) {
            return sendResourceReadError(response, {
                code: error.code || 'invalid_args',
                resource,
                detail: error.message,
                status: error.status || 400,
            });
        }
        console.error('Error reading preset:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource,
            detail: 'Failed to read the preset.',
            status: 500,
        });
    }
});

router.get('/extension', async function (request, response) {
    const apiId = String(request.query?.apiId || '');
    const name = String(request.query?.name || '');
    const hasKey = typeof request.query?.key === 'string';
    const key = hasKey ? request.query.key : '';
    const resource = `preset-ext:${apiId}:${name}:${key}`;
    if (!apiId || !name || !hasKey) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource,
            detail: 'Expected an API id, preset name, and extension key.',
            status: 400,
        });
    }
    if (!assertMatchingQueryAccount(request, response, resource)) {
        return;
    }
    try {
        const read = await getPresetExtension(ownerFromRequest(request), apiId, name, key, { includeEnvelope: true });
        if (!read.exists) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: read.resource,
                detail: read.detail || 'Preset does not exist.',
                status: 404,
            });
        }
        if (!read.valid) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: read.resource,
                detail: read.detail || 'Preset document is not valid JSON.',
                status: 422,
            });
        }
        return sendJsonResource(request, response, {
            resource: read.resource,
            value: read.value,
            cacheEntry: read.cacheEntry,
            retainText: false,
        });
    } catch (error) {
        if (error instanceof PresetValidationError) {
            return sendResourceReadError(response, {
                code: error.code || 'invalid_args',
                resource,
                detail: error.message,
                status: error.status || 400,
            });
        }
        console.error('Error reading preset:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource,
            detail: 'Failed to read the preset.',
            status: 500,
        });
    }
});

router.post('/save', async function (request, response, next) {
    try {
        const saved = await savePreset(
            ownerFromRequest(request),
            request.body?.apiId,
            request.body?.name,
            request.body?.preset,
            { syncGate: false },
        );
        return response.send(saved);
    } catch (error) {
        if (error instanceof PresetValidationError) {
            if (!request.body?.preset || error.message === 'Unknown preset API id.') {
                return response.sendStatus(400);
            }
            return response.status(400).send({ error: error.message });
        }
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error saving preset:', error);
        return response.sendStatus(500);
    }
});

router.get('/state/get', async function (request, response) {
    const apiId = String(request.query?.apiId || '');
    const name = String(request.query?.name || '');
    const namespace = String(request.query?.namespace || '');
    const resource = `preset-state:${apiId}:${name}:${namespace}`;
    try {
        const data = await getPresetState(ownerFromRequest(request), apiId, name, namespace);
        return sendJsonResource(request, response, {
            resource,
            value: { ok: true, data },
        });
    } catch (error) {
        if (error?.code === 'PRESET_DOCUMENT_INVALID' || error instanceof UnreadableResourceError) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource,
                detail: error.message || 'Preset state document is not valid JSON.',
                status: 422,
            });
        }
        if (error instanceof PresetValidationError) {
            return sendResourceReadError(response, {
                code: error.code || 'invalid_args',
                resource,
                detail: error.message,
                status: error.status || 400,
            });
        }
        console.error('Error reading preset state sidecar:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource,
            detail: 'Failed to read preset state.',
            status: 500,
        });
    }
});

router.post('/state/get', async function (request, response) {
    try {
        const data = await getPresetState(
            ownerFromRequest(request),
            request.body?.apiId,
            request.body?.name,
            request.body?.namespace,
        );
        return response.send({ ok: true, data });
    } catch (error) {
        if (error?.code === 'PRESET_DOCUMENT_INVALID' || error instanceof UnreadableResourceError) {
            return response.status(422).send({
                code: 'invalid_resource',
                error: error.message || 'Preset state document is not valid JSON.',
            });
        }
        if (error instanceof PresetValidationError) {
            return response.status(400).send({ error: error.message });
        }
        console.error('Error reading preset state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/list', async function (request, response) {
    try {
        const namespaces = await listPresetStateNamespaces(
            ownerFromRequest(request),
            request.body?.apiId,
            request.body?.name,
        );
        return response.send({ ok: true, namespaces });
    } catch (error) {
        if (error instanceof PresetValidationError) {
            return response.status(400).send({ error: error.message });
        }
        console.error('Error listing preset state sidecars:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/get-batch', async function (request, response) {
    try {
        const rawNamespaces = Array.isArray(request.body?.namespaces) ? request.body.namespaces : [];
        const namespaces = [...new Set(rawNamespaces
            .map((ns) => String(ns || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_'))
            .filter(Boolean))];
        if (!namespaces.length) {
            return response.status(400).send({ error: 'Expected body.namespaces array.' });
        }

        const owner = ownerFromRequest(request);
        const data = {};
        for (const ns of namespaces) {
            data[ns] = await getPresetState(owner, request.body?.apiId, request.body?.name, ns);
        }

        return response.send({ ok: true, data });
    } catch (error) {
        if (error instanceof PresetValidationError) {
            return response.status(400).send({ error: error.message });
        }
        console.error('Error reading preset state sidecars:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/patch', async function (request, response, next) {
    try {
        const operations = Array.isArray(request.body?.operations)
            ? request.body.operations
            : (request.body?.operation && typeof request.body.operation === 'object' ? [request.body.operation] : []);
        const result = await patchPresetState(
            ownerFromRequest(request),
            request.body?.apiId,
            request.body?.name,
            request.body?.namespace,
            operations,
            { syncGate: false },
        );
        return response.send(result);
    } catch (error) {
        if (error instanceof PresetDomainError) {
            return response.status(error.status || 400).send({ error: error.message });
        }
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error patching preset state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/delete', async function (request, response, next) {
    try {
        const result = await deletePresetState(
            ownerFromRequest(request),
            request.body?.apiId,
            request.body?.name,
            request.body?.namespace,
            { syncGate: false },
        );
        return response.send(result);
    } catch (error) {
        if (error instanceof PresetValidationError) {
            return response.status(400).send({ error: error.message });
        }
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error deleting preset state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/delete-all', async function (request, response, next) {
    try {
        const result = await deleteAllPresetStates(
            ownerFromRequest(request),
            request.body?.apiId,
            request.body?.name,
            { syncGate: false },
        );
        return response.send(result);
    } catch (error) {
        if (error instanceof PresetValidationError) {
            return response.status(400).send({ error: error.message });
        }
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error deleting preset state sidecars:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/rename', async function (request, response, next) {
    try {
        const result = await renamePresetStates(
            ownerFromRequest(request),
            request.body?.apiId,
            request.body?.oldName,
            request.body?.newName,
            { syncGate: false },
        );
        return response.send(result);
    } catch (error) {
        if (error instanceof PresetDomainError) {
            return response.status(error.status || 400).send({ error: error.message });
        }
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error renaming preset state sidecars:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/patch', async function (request, response, next) {
    try {
        const operations = Array.isArray(request.body?.operations)
            ? request.body.operations
            : (request.body?.operation ? [request.body.operation] : []);
        const result = await patchPreset(
            ownerFromRequest(request),
            request.body?.apiId,
            request.body?.name,
            operations,
            { syncGate: false },
        );
        return response.send(result);
    } catch (error) {
        if (error instanceof PresetValidationError && error.message === 'Unknown preset API id.') {
            return response.sendStatus(400);
        }
        if (error instanceof PresetNotFoundError) {
            return response.status(404).send({ error: error.message });
        }
        if (error instanceof PresetDomainError) {
            return response.status(error.status || 400).send({
                error: error.message,
                ...(error.code ? { code: error.code } : {}),
                ...(error.details !== undefined ? { details: error.details } : {}),
            });
        }
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error patching preset:', error);
        return response.status(500).send({ error: 'Failed to patch preset.' });
    }
});

router.post('/delete', async function (request, response, next) {
    try {
        await deletePreset(
            ownerFromRequest(request),
            request.body?.apiId,
            request.body?.name,
            { syncGate: false },
        );
        return response.sendStatus(200);
    } catch (error) {
        if (error instanceof PresetValidationError) {
            return response.sendStatus(400);
        }
        if (error instanceof PresetNotFoundError) {
            return response.sendStatus(404);
        }
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error deleting preset:', error);
        return response.sendStatus(500);
    }
});

router.post('/rename', async function (request, response) {
    try {
        if (!isPlainRecord(request.body)) {
            return response.status(400).send({ error: 'Request body must be a JSON object.' });
        }
        const result = await renamePreset(ownerFromRequest(request), {
            apiId: request.body.apiId,
            oldName: request.body.oldName,
            newName: request.body.newName,
            syncGate: false,
        });
        return response.send(result);
    } catch (error) {
        return sendPresetLifecycleError(response, error, 'POST /api/presets/rename failed:');
    }
});

router.post('/delete-batch', async function (request, response) {
    try {
        if (!isPlainRecord(request.body)) {
            return response.status(400).send({ error: 'Request body must be a JSON object.' });
        }
        const result = await deletePresetsBatch(ownerFromRequest(request), {
            apiId: request.body.apiId,
            names: request.body.names,
            undoable: request.body.undoable === undefined ? true : request.body.undoable,
            syncGate: false,
        });
        return response.send(result);
    } catch (error) {
        return sendPresetLifecycleError(response, error, 'POST /api/presets/delete-batch failed:');
    }
});

// Read-only default template lookup (consumed by callers expecting `{ isDefault, preset }`).
router.post('/restore', async function (request, response) {
    try {
        const result = await getDefaultPreset(
            ownerFromRequest(request),
            request.body?.apiId,
            request.body?.name,
        );
        return response.send(result);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/restore-default', async function (request, response) {
    try {
        if (!isPlainRecord(request.body)) {
            return response.status(400).send({ error: 'Request body must be a JSON object.' });
        }
        const result = await restoreDefaultPreset(ownerFromRequest(request), {
            apiId: request.body.apiId,
            name: request.body.name,
            syncGate: false,
        });
        return response.send(result);
    } catch (error) {
        return sendPresetLifecycleError(response, error, 'POST /api/presets/restore-default failed:');
    }
});

router.post('/import-url', createImportUrlHandler());
