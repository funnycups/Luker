import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import sanitize from 'sanitize-filename';

import { sendJsonResource, sendResourceReadError } from '../http-resource-cache.js';
import { uploadAvatarMiddleware } from '../middleware/multerMonkeyPatch.js';
import { StorageReadOnlyError } from '../storage/errors.js';
import { getWorldInfoRepo } from '../storage/index.js';
import { QuotaExceededError } from '../users/quota-middleware.js';
import {
    WorldInfoConflictError,
    WorldInfoDomainError,
    WorldInfoNotFoundError,
    WorldInfoValidationError,
} from '../worldinfo/errors.js';
import {
    deleteWorldInfo,
    deleteWorldInfoBatch,
    findMatchingWorldInfoFilename,
    getWorldInfo,
    getWorldInfoBatch,
    importWorldInfo,
    listWorldInfo,
    listWorldInfoWithMetadata,
    normalizeWorldInfoFile,
    patchWorldInfo,
    renameWorldInfo,
    sanitizeImportedWorldInfoFilename,
    saveWorldInfo,
} from '../worldinfo/service.js';

export {
    findMatchingWorldInfoFilename,
    normalizeWorldInfoFile,
    sanitizeImportedWorldInfoFilename,
};

/**
 * Reads a World Info file directly from disk and returns its contents.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {string} worldInfoName Name of the World Info file
 * @param {boolean} allowDummy If true, returns an empty object if the file doesn't exist
 * @returns {object} World Info file contents
 */
export function readWorldInfoFile(directories, worldInfoName, allowDummy) {
    const dummyObject = allowDummy ? { entries: {} } : null;

    if (!worldInfoName) {
        return dummyObject;
    }

    const filename = resolveWorldInfoFilename(directories.worlds, worldInfoName);
    const pathToWorldInfo = path.join(directories.worlds, filename);

    if (!fs.existsSync(pathToWorldInfo)) {
        console.error(`World info file ${filename} doesn't exist.`);
        return dummyObject;
    }

    const worldInfoText = fs.readFileSync(pathToWorldInfo, 'utf8');
    const worldInfo = JSON.parse(worldInfoText);
    return worldInfo;
}

/**
 * Resolves a World Info filename from a display name using tolerant matching.
 * @param {string} directory
 * @param {string} worldInfoName
 * @returns {string}
 */
export function resolveWorldInfoFilename(directory, worldInfoName) {
    const requested = String(worldInfoName || '').trim();
    const exactFilename = sanitize(`${requested}.json`);
    const exactPath = path.join(directory, exactFilename);
    if (requested && fs.existsSync(exactPath)) {
        return exactFilename;
    }

    const jsonFiles = fs.readdirSync(directory)
        .filter((file) => path.extname(file).toLowerCase() === '.json');
    return findMatchingWorldInfoFilename(jsonFiles, requested) || exactFilename;
}

export async function getWorldInfoListWithMetadata(handle) {
    return listWorldInfoWithMetadata({ handle });
}

export const router = express.Router();

function ownerFromRequest(request) {
    return {
        handle: request.user.profile.handle,
        directories: request.user.directories,
    };
}

function sendWorldLifecycleError(response, error, logLabel) {
    if (error instanceof QuotaExceededError) {
        return response.status(413).json(error.toResponseBody());
    }
    if (error instanceof StorageReadOnlyError) {
        return response.status(503).send({ error: 'storage_read_only', message: error.message });
    }
    if (error instanceof WorldInfoConflictError) {
        const payload = { code: error.code, error: error.message };
        if (error.details?.conflicts !== undefined) {
            payload.conflicts = error.details.conflicts;
        } else if (error.details !== undefined) {
            payload.details = error.details;
        }
        return response.status(error.status || 409).send(payload);
    }
    if (error instanceof WorldInfoNotFoundError) {
        return response.status(404).send({ code: error.code || 'not_found', error: error.message });
    }
    if (error instanceof WorldInfoValidationError) {
        return response.status(error.status || 400).send({ code: error.code || 'invalid_args', error: error.message });
    }
    if (error instanceof WorldInfoDomainError && error.status && error.code) {
        return response.status(error.status).send({ code: error.code, error: error.message });
    }
    console.error(logLabel, error);
    return response.status(500).send({ error: 'Internal server error.' });
}

router.get('/list', async (request, response) => {
    try {
        const owner = ownerFromRequest(request);
        if (request.query?.includeMetadata === 'true') {
            const value = await listWorldInfoWithMetadata(owner);
            return sendJsonResource(request, response, {
                resource: 'world-list:meta',
                value,
            });
        }
        const names = await listWorldInfo(owner);
        return sendJsonResource(request, response, {
            resource: 'world-list',
            value: { names },
        });
    } catch (error) {
        console.error('Error reading World Info names:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: 'world-list',
            detail: 'Failed to read the World Info directory.',
            status: 500,
        });
    }
});

router.get('/get', async (request, response) => {
    const requested = String(request.query?.name || '').trim();
    if (!requested) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: 'world',
            detail: 'Expected a World Info name.',
            status: 400,
        });
    }
    try {
        // Leave syncGate enabled (default): GET /get is not covered by
        // syncWriteGateMiddleware, so read-time normalization acquires the gate itself.
        const result = await getWorldInfo(ownerFromRequest(request), requested, {
            includeEnvelope: true,
        });
        if (!result.exists) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: `world:${requested}`,
                detail: 'World Info does not exist.',
                status: 404,
            });
        }
        if (!result.valid) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: `world:${result.canonical}`,
                detail: 'World Info is not a valid JSON object.',
                status: 422,
            });
        }
        return sendJsonResource(request, response, {
            resource: `world:${result.canonical}`,
            value: result.value,
            cacheEntry: result.cacheEntry,
        });
    } catch (error) {
        console.error('Error reading World Info:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: `world:${requested}`,
            detail: 'Failed to read World Info.',
            status: 500,
        });
    }
});

router.post('/list', async (request, response) => {
    try {
        const items = await listWorldInfo(ownerFromRequest(request), { includeMetadata: true });
        return response.send(items);
    } catch (err) {
        console.error('Error reading World Info directory:', err);
        return response.sendStatus(500);
    }
});

router.post('/list-lite', async (request, response) => {
    try {
        const names = await listWorldInfo(ownerFromRequest(request));
        return response.send({ names });
    } catch (err) {
        console.error('Error reading World Info names:', err);
        return response.sendStatus(500);
    }
});

router.post('/get', async (request, response) => {
    if (!request.body?.name) {
        return response.sendStatus(400);
    }

    const name = typeof request.body.name === 'string' ? request.body.name.trim() : '';
    if (!name) {
        return response.send({ entries: {} });
    }

    try {
        // Leave syncGate enabled (default): POST /get is not in GATED_ROUTES.
        const file = await getWorldInfo(ownerFromRequest(request), name, {
            allowDummy: true,
        });
        return response.send(file);
    } catch (error) {
        return sendWorldLifecycleError(response, error, 'POST /api/worldinfo/get failed:');
    }
});

router.post('/get-batch', async (request, response) => {
    try {
        // Leave syncGate enabled (default): POST /get-batch is not in GATED_ROUTES.
        const data = await getWorldInfoBatch(ownerFromRequest(request), request.body?.names, {
            allowDummy: true,
        });
        return response.send({ data });
    } catch (error) {
        return sendWorldLifecycleError(response, error, 'POST /api/worldinfo/get-batch failed:');
    }
});

router.post('/delete', async (request, response) => {
    if (!request.body?.name) {
        return response.sendStatus(400);
    }

    const owner = ownerFromRequest(request);
    try {
        const { expectedVersion, onlyIfUnbound } = request.body;
        const result = await deleteWorldInfo(owner, request.body.name, {
            expectedVersion,
            onlyIfUnbound,
            syncGate: false,
        });
        const ops = Array.isArray(result?.settingsDelta?.operations) ? result.settingsDelta.operations : [];
        if (ops.length > 0) {
            response.setHeader('X-Settings-Delta', Buffer.from(JSON.stringify(ops), 'utf8').toString('base64'));
        }
        return response.sendStatus(200);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        if (error instanceof WorldInfoValidationError) {
            return response.status(400).send({ error: error.message });
        }
        if (error instanceof WorldInfoNotFoundError) {
            return response.status(404).send({ code: error.code || 'world_missing', resourceState: 'missing' });
        }
        let resourceState;
        try {
            const exists = Object.hasOwn(error, 'worldDeletionExists')
                ? await error.worldDeletionExists()
                : await getWorldInfoRepo().exists(owner.handle, request.body.name);
            resourceState = exists ? 'present' : 'missing';
        } catch (inspectionError) {
            console.error(`Cannot determine deletion state for World Info '${request.body.name}':`, inspectionError);
            resourceState = 'unknown';
        }
        if (error instanceof WorldInfoConflictError) {
            return response.status(409).send({ code: error.code, details: error.details, resourceState });
        }
        console.error(`Error deleting World Info '${request.body.name}':`, error);
        return response.status(500).send({ code: 'world_delete_failed', resourceState });
    }
});

router.post('/import', uploadAvatarMiddleware, async (request, response) => {
    if (!request.file) return response.sendStatus(400);

    const pathToUpload = request.file.path || (request.file.destination && request.file.filename
        ? path.join(request.file.destination, request.file.filename)
        : null);

    try {
        const rawContent = request.body.convertedData
            ? undefined
            : fs.readFileSync(pathToUpload, 'utf8');

        const result = await importWorldInfo(ownerFromRequest(request), {
            originalName: request.file.originalname,
            rawContent,
            convertedData: request.body.convertedData,
            syncGate: false,
        });
        return response.send({ name: result.name });
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: err.message });
        }
        if (err instanceof WorldInfoValidationError) {
            return err.code === 'invalid_name'
                ? response.status(400).send({ error: err.message })
                : response.status(400).send(err.message);
        }
        console.error('Error importing world info:', err);
        return response.sendStatus(500);
    } finally {
        if (pathToUpload) {
            try {
                fs.rmSync(pathToUpload, { force: true });
            } catch (cleanupErr) {
                console.warn('Failed to clean up uploaded world info file:', pathToUpload, cleanupErr);
            }
        }
    }
});

router.post('/edit', async (request, response) => {
    if (!request.body) {
        return response.sendStatus(400);
    }

    try {
        const result = await saveWorldInfo(ownerFromRequest(request), request.body.name, request.body.data, {
            syncGate: false,
        });
        response.setHeader('X-World-Version', result.version);
        return response.send({ ok: true });
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: err.message });
        }
        if (err instanceof WorldInfoValidationError) {
            return err.code === 'invalid_name'
                ? response.status(400).send({ error: err.message })
                : response.status(400).send(err.message);
        }
        console.error('Error editing world info:', err);
        return response.sendStatus(500);
    }
});

router.post('/patch', async (request, response) => {
    try {
        const operations = request.body?.operations !== undefined
            ? request.body.operations
            : request.body?.operation;
        const result = await patchWorldInfo(ownerFromRequest(request), request.body?.name, operations, {
            syncGate: false,
            returnDoc: false,
        });
        return response.send({ ok: true, applied: result.applied });
    } catch (error) {
        if (error instanceof QuotaExceededError) {
            return response.status(413).json(error.toResponseBody());
        }
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        if (error instanceof WorldInfoConflictError && error.code === 'patch_test_failed') {
            return response.status(409).send({
                error: error.message,
                code: error.code,
                details: error.details,
            });
        }
        if (error instanceof WorldInfoValidationError) {
            if (error.code === 'invalid_resource') {
                return response.status(error.status || 422).send({ error: error.message, code: 'invalid_resource' });
            }
            return error.code === 'patch_payload_invalid'
                ? response.status(400).send({ error: error.message, code: error.code, details: error.details })
                : response.status(error.status || 400).send({ error: error.message });
        }
        console.error('Error patching world info:', error);
        return response.status(500).send({ error: 'Failed to patch world info.' });
    }
});

router.post('/rename', async (request, response) => {
    try {
        if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
            return response.status(400).send({ error: 'Request body must be a JSON object.' });
        }
        const result = await renameWorldInfo(ownerFromRequest(request), {
            oldName: request.body.oldName,
            newName: request.body.newName,
            updateBoundCharacters: request.body.updateBoundCharacters,
            activeChat: request.body.activeChat,
            syncGate: false,
        });
        return response.send(result);
    } catch (error) {
        return sendWorldLifecycleError(response, error, 'POST /api/worldinfo/rename failed:');
    }
});

router.post('/delete-batch', async (request, response) => {
    try {
        if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
            return response.status(400).send({ error: 'Request body must be a JSON object.' });
        }
        const result = await deleteWorldInfoBatch(ownerFromRequest(request), {
            names: request.body.names,
            onlyIfUnbound: request.body.onlyIfUnbound,
            undoable: request.body.undoable,
            syncGate: false,
        });
        return response.send(result);
    } catch (error) {
        return sendWorldLifecycleError(response, error, 'POST /api/worldinfo/delete-batch failed:');
    }
});
