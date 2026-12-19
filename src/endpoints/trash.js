import express from 'express';

import { isForwardedStorageError } from '../middleware/storage-errors.js';
import {
    TrashConflictError,
    TrashError,
    TrashNotFoundError,
    TrashValidationError,
} from '../trash/errors.js';
import { commitTrashEntry, restoreTrashEntry } from '../trash/service.js';

export const router = express.Router();

function handleTrashRouteError(error, response, next, logLabel) {
    if (isForwardedStorageError(error)) {
        return next(error);
    }
    if (error instanceof TrashValidationError) {
        return response.status(400).json({
            code: error.code,
            error: error.message,
        });
    }
    if (error instanceof TrashNotFoundError) {
        return response.status(404).json({
            code: error.code,
            error: error.message,
        });
    }
    if (error instanceof TrashConflictError) {
        return response.status(409).json({
            code: 'restore_collision',
            error: error.message,
            conflicts: error.conflicts,
        });
    }
    if (error instanceof TrashError) {
        return response.status(error.status || 500).json({
            code: error.code,
            error: error.message,
        });
    }
    console.error(`${logLabel}:`, error);
    return response.sendStatus(500);
}

function buildOwnerFromRequest(request) {
    return {
        handle: request.user?.profile?.handle,
        directories: request.user?.directories,
    };
}

router.post('/restore', async (request, response, next) => {
    try {
        const owner = buildOwnerFromRequest(request);
        const result = await restoreTrashEntry(owner, request.body?.tokenId, { syncGate: false });
        return response.json(result);
    } catch (error) {
        return handleTrashRouteError(error, response, next, 'Trash restore failed');
    }
});

router.post('/commit', async (request, response, next) => {
    try {
        const owner = buildOwnerFromRequest(request);
        const result = await commitTrashEntry(owner, request.body?.tokenId);
        return response.json(result);
    } catch (error) {
        return handleTrashRouteError(error, response, next, 'Trash commit failed');
    }
});
