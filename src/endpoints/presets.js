import express from 'express';
import sanitize from 'sanitize-filename';

import { NotFoundError, ConflictError, PatchTestFailedError, PatchMissingParentError, UnsupportedPatchOpError, InvalidArgumentError, StorageReadOnlyError } from '../storage/errors.js';
import { applyJsonPatch } from '../storage/repositories/json-patch.js';
import { getPresetRepo } from '../storage/index.js';
import { PRESET_FOLDER_BY_API_ID } from '../storage/repositories/preset-repo.js';
import { assertSafeRepoName } from '../storage/name-validation.js';

import { getDefaultPresetFile, getDefaultPresets } from './content-manager.js';
import { sendJsonResource, sendResourceReadError } from '../http-resource-cache.js';
import { createImportUrlHandler } from './preset-url-import.js';

export const router = express.Router();

function isForwardedStorageError(error) {
    return error instanceof StorageReadOnlyError
        || error instanceof ConflictError
        || error instanceof NotFoundError;
}

function isValidApiId(apiId) {
    return Object.prototype.hasOwnProperty.call(PRESET_FOLDER_BY_API_ID, apiId);
}

function sanitizePresetName(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || /^\.+$/.test(trimmed)) {
        return '';
    }
    const sanitized = sanitize(`${trimmed}.json`);
    return sanitized.toLowerCase().endsWith('.json') && sanitized.length > '.json'.length
        ? sanitized.slice(0, -'.json'.length)
        : '';
}

function normalizePresetStateNamespace(namespace) {
    const raw = String(namespace || '').trim().toLowerCase();
    if (!raw) {
        return '';
    }
    return raw.replace(/[^a-z0-9._-]/g, '_').slice(0, 96);
}

function presetFolderForApiId(apiId, directories) {
    const dirKey = PRESET_FOLDER_BY_API_ID[apiId];
    if (!dirKey) return null;
    return directories[dirKey] ?? null;
}

function mapPatchError(error, response) {
    if (error instanceof PatchTestFailedError || error instanceof PatchMissingParentError) {
        return response.status(409).send({
            error: 'Preset patch test conflict.',
            code: 'patch_test_failed',
            details: String(error?.message || ''),
        });
    }
    if (error instanceof UnsupportedPatchOpError) {
        return response.status(400).send({
            error: 'Invalid preset patch payload.',
            code: 'patch_payload_invalid',
            details: String(error?.message || ''),
        });
    }
    return null;
}

function mapStatePatchError(error, response) {
    if (error instanceof PatchTestFailedError || error instanceof PatchMissingParentError) {
        return response.status(409).send({ error: 'Preset state patch conflict.' });
    }
    if (error instanceof UnsupportedPatchOpError) {
        return response.status(400).send({ error: 'Invalid preset state patch payload.' });
    }
    return null;
}

router.get('/list', async function (request, response) {
    const apiId = String(request.query?.apiId || '');
    if (!isValidApiId(apiId)) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: `preset-list:${apiId}`,
            detail: 'Unknown preset API id.',
            status: 400,
        });
    }
    try {
        const entries = await getPresetRepo().list(request.user.profile.handle, apiId);
        const names = entries
            .map(entry => entry?.key?.name)
            .filter(name => typeof name === 'string' && name.length > 0)
            .sort((a, b) => a.localeCompare(b));
        return sendJsonResource(request, response, {
            resource: `preset-list:${apiId}`,
            value: { names },
        });
    } catch (error) {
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
    if (!isValidApiId(apiId) || !name) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: `preset:${apiId}:${name}`,
            detail: 'Expected an API id and preset name.',
            status: 400,
        });
    }
    try {
        const handle = request.user.profile.handle;
        const result = await getPresetRepo().read(handle, apiId, name);
        if (!result.exists) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: `preset:${apiId}:${name}`,
                detail: 'Preset does not exist.',
                status: 404,
            });
        }
        if (!result.valid) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: `preset:${apiId}:${name}`,
                detail: result.detail || 'Preset document is not valid JSON.',
                status: 422,
            });
        }
        return sendJsonResource(request, response, {
            resource: `preset:${apiId}:${name}`,
            value: result.value,
            cacheEntry: result.cacheEntry,
        });
    } catch (error) {
        console.error('Error reading preset:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: `preset:${apiId}:${name}`,
            detail: 'Failed to read the preset.',
            status: 500,
        });
    }
});

router.post('/save', async function (request, response, next) {
    const apiId = request.body?.apiId;
    if (!request.body?.preset) {
        return response.sendStatus(400);
    }
    if (!isValidApiId(apiId)) {
        return response.sendStatus(400);
    }
    let name;
    try {
        name = assertSafeRepoName(request.body?.name);
    } catch (err) {
        if (err instanceof InvalidArgumentError) {
            return response.status(400).send({ error: err.message });
        }
        throw err;
    }

    try {
        const handle = request.user.profile.handle;
        await getPresetRepo().save(handle, apiId, name, request.body.preset);
        return response.send({ name });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error saving preset:', error);
        return response.sendStatus(500);
    }
});

router.get('/state/get', async function (request, response) {
    const apiId = String(request.query?.apiId || '');
    const name = sanitizePresetName(request.query?.name);
    const namespace = normalizePresetStateNamespace(request.query?.namespace);
    const resource = `preset-state:${apiId}:${name}:${namespace}`;
    if (!isValidApiId(apiId) || !name) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource,
            detail: 'Expected an API id and preset name.',
            status: 400,
        });
    }
    if (!namespace) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource,
            detail: 'Expected a state namespace.',
            status: 400,
        });
    }
    try {
        const data = await getPresetRepo().getState(request.user.profile.handle, apiId, name, namespace);
        return sendJsonResource(request, response, {
            resource,
            value: { ok: true, data },
        });
    } catch (error) {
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
        const apiId = request.body?.apiId;
        const name = sanitizePresetName(request.body?.name);
        const namespace = normalizePresetStateNamespace(request.body?.namespace);
        if (!isValidApiId(apiId) || !name) {
            return response.status(400).send({ error: 'Invalid preset target payload.' });
        }
        if (!namespace) {
            return response.status(400).send({ error: 'Expected body.namespace string.' });
        }

        const handle = request.user.profile.handle;
        const data = await getPresetRepo().getState(handle, apiId, name, namespace);
        return response.send({ ok: true, data });
    } catch (error) {
        console.error('Error reading preset state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/get-batch', async function (request, response) {
    try {
        const apiId = request.body?.apiId;
        const name = sanitizePresetName(request.body?.name);
        if (!isValidApiId(apiId) || !name) {
            return response.status(400).send({ error: 'Invalid preset target payload.' });
        }

        const namespaces = [...new Set((Array.isArray(request.body?.namespaces) ? request.body.namespaces : [])
            .map((ns) => normalizePresetStateNamespace(ns))
            .filter(Boolean))];
        if (!namespaces.length) {
            return response.status(400).send({ error: 'Expected body.namespaces array.' });
        }

        const handle = request.user.profile.handle;
        const repo = getPresetRepo();
        const data = {};
        for (const ns of namespaces) {
            data[ns] = await repo.getState(handle, apiId, name, ns);
        }

        return response.send({ ok: true, data });
    } catch (error) {
        console.error('Error reading preset state sidecars:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/patch', async function (request, response, next) {
    try {
        const apiId = request.body?.apiId;
        const name = sanitizePresetName(request.body?.name);
        const namespace = normalizePresetStateNamespace(request.body?.namespace);
        if (!isValidApiId(apiId) || !name) {
            return response.status(400).send({ error: 'Invalid preset target payload.' });
        }
        if (!namespace) {
            return response.status(400).send({ error: 'Expected body.namespace string.' });
        }

        const operations = Array.isArray(request.body?.operations)
            ? request.body.operations
            : (request.body?.operation && typeof request.body.operation === 'object' ? [request.body.operation] : []);
        if (operations.length === 0) {
            return response.status(400).send({ error: 'No preset state patch operations found. Expected body.operations or body.operation.' });
        }

        const handle = request.user.profile.handle;
        const repo = getPresetRepo();
        const existing = await repo.getState(handle, apiId, name, namespace);
        const seed = existing ?? {};

        let patchedState;
        try {
            patchedState = applyJsonPatch(seed, operations);
        } catch (error) {
            const mapped = mapStatePatchError(error, response);
            if (mapped) {
                return mapped;
            }
            throw error;
        }

        await repo.setState(handle, apiId, name, namespace, patchedState);
        return response.send({
            ok: true,
            applied: operations.length,
            created: existing == null,
        });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error patching preset state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/delete', async function (request, response, next) {
    try {
        const apiId = request.body?.apiId;
        const name = sanitizePresetName(request.body?.name);
        const namespace = normalizePresetStateNamespace(request.body?.namespace);
        if (!isValidApiId(apiId) || !name) {
            return response.status(400).send({ error: 'Invalid preset target payload.' });
        }
        if (!namespace) {
            return response.status(400).send({ error: 'Expected body.namespace string.' });
        }

        const handle = request.user.profile.handle;
        const deleted = await getPresetRepo().deleteState(handle, apiId, name, namespace);
        return response.send({ ok: true, deleted });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error deleting preset state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/delete-all', async function (request, response, next) {
    try {
        const apiId = request.body?.apiId;
        const name = sanitizePresetName(request.body?.name);
        if (!isValidApiId(apiId) || !name) {
            return response.status(400).send({ error: 'Invalid preset target payload.' });
        }

        const handle = request.user.profile.handle;
        const deleted = await getPresetRepo().deleteAllStates(handle, apiId, name);
        return response.send({ ok: true, deleted });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error deleting preset state sidecars:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/rename', async function (request, response, next) {
    try {
        const apiId = request.body?.apiId;
        const oldName = sanitizePresetName(request.body?.oldName);
        if (!isValidApiId(apiId) || !oldName) {
            return response.status(400).send({ error: 'Invalid preset state rename payload.' });
        }
        let newName;
        try {
            newName = assertSafeRepoName(request.body?.newName, { field: 'newName' });
        } catch (err) {
            if (err instanceof InvalidArgumentError) {
                return response.status(400).send({ error: err.message });
            }
            throw err;
        }
        if (oldName === newName) {
            return response.send({ ok: true, renamed: 0 });
        }

        const handle = request.user.profile.handle;
        const renamed = await getPresetRepo().renameStates(handle, apiId, oldName, newName);
        return response.send({ ok: true, renamed });
    } catch (error) {
        if (error instanceof ConflictError && error.code === 'preset_state_rename_collision') {
            return response.status(409).send({ error: 'Preset state rename collision.' });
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
        const apiId = request.body?.apiId;
        const name = sanitizePresetName(request.body?.name);
        const operations = Array.isArray(request.body?.operations)
            ? request.body.operations
            : (request.body?.operation ? [request.body.operation] : []);

        if (!name) {
            return response.status(400).send({ error: 'Preset name is required.' });
        }
        if (!Array.isArray(operations) || operations.length === 0) {
            return response.status(400).send({ error: 'No preset patch operations found. Expected body.operations or body.operation.' });
        }
        if (!isValidApiId(apiId)) {
            return response.sendStatus(400);
        }

        const handle = request.user.profile.handle;
        try {
            await getPresetRepo().patch(handle, apiId, name, operations);
        } catch (error) {
            if (error instanceof NotFoundError) {
                return response.status(404).send({ error: 'Preset file not found.' });
            }
            const mapped = mapPatchError(error, response);
            if (mapped) {
                return mapped;
            }
            throw error;
        }

        return response.send({ result: 'ok', applied: operations.length, name });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error patching preset:', error);
        return response.status(500).send({ error: 'Failed to patch preset.' });
    }
});

router.post('/delete', async function (request, response, next) {
    const apiId = request.body?.apiId;
    const name = sanitizePresetName(request.body?.name);
    if (!name) {
        return response.sendStatus(400);
    }
    if (!isValidApiId(apiId)) {
        return response.sendStatus(400);
    }

    try {
        const handle = request.user.profile.handle;
        const repo = getPresetRepo();
        if (!(await repo.exists(handle, apiId, name))) {
            return response.sendStatus(404);
        }
        await repo.delete(handle, apiId, name);
        return response.sendStatus(200);
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error deleting preset:', error);
        return response.sendStatus(500);
    }
});

router.post('/restore', function (request, response) {
    try {
        const apiId = request.body.apiId;
        const directories = request.user.directories;
        const name = sanitizePresetName(request.body?.name);
        const defaultPresets = getDefaultPresets(directories);

        const folder = presetFolderForApiId(apiId, directories);
        const defaultPreset = folder
            ? defaultPresets.find(p => p.name === name && p.folder === folder)
            : null;

        const result = { isDefault: false, preset: {} };

        if (defaultPreset) {
            result.isDefault = true;
            result.preset = getDefaultPresetFile(defaultPreset.filename) || {};
        }

        return response.send(result);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/import-url', createImportUrlHandler());
