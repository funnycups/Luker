import express from 'express';

import { ChatValidationError } from '../chats/errors.js';
import { GroupNotFoundError, GroupValidationError } from '../groups/errors.js';
import { migrateGroupChatsMetadataFormat } from '../groups/migration.js';
import {
    createGroup,
    deleteGroup,
    deleteGroupAtomic,
    editGroup,
    getGroup,
    getGroupsSnapshot as getGroupsSnapshotForOwner,
    listGroups,
} from '../groups/service.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';
import { ConflictError, StorageReadOnlyError } from '../storage/errors.js';
import { TrashConflictError, TrashValidationError } from '../trash/errors.js';

export { migrateGroupChatsMetadataFormat };

export const router = express.Router();

function ownerFromRequest(request) {
    return {
        handle: request.user.profile.handle,
        directories: request.user.directories,
    };
}

/**
 * Backward-compatible handle-based wrapper around `src/groups/service.js:getGroupsSnapshot`.
 * @param {string} handle User profile handle
 * @returns {Promise<object[]>}
 */
export async function getGroupsSnapshot(handle) {
    return getGroupsSnapshotForOwner({ handle });
}

router.post('/all', async (request, response) => {
    try {
        const groups = await listGroups(ownerFromRequest(request));
        return response.send(groups);
    } catch (error) {
        console.error('Error listing groups:', error);
        return response.sendStatus(500);
    }
});

router.post('/create', async (request, response, next) => {
    try {
        if (!request.body) {
            return response.sendStatus(400);
        }
        const groupMetadata = await createGroup(ownerFromRequest(request), request.body, { syncGate: false });
        return response.send(groupMetadata);
    } catch (error) {
        if (error instanceof GroupValidationError) {
            return response.status(400).send({ error: error.message });
        }
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error creating group:', error);
        return response.sendStatus(500);
    }
});

router.post('/edit', getFileNameValidationFunction('id'), async (request, response, next) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }
        await editGroup(ownerFromRequest(request), request.body, { syncGate: false });
        return response.send({ ok: true });
    } catch (error) {
        if (error instanceof GroupValidationError) {
            return response.status(400).send({ error: error.message });
        }
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error editing group:', error);
        return response.sendStatus(500);
    }
});

router.post('/delete', getFileNameValidationFunction('id'), async (request, response, next) => {
    if (!request.body || !request.body.id) {
        return response.sendStatus(400);
    }

    const owner = ownerFromRequest(request);
    const id = request.body.id;
    try {
        await deleteGroup(owner, id, { syncGate: false });
        return response.send({ ok: true });
    } catch (error) {
        if (error instanceof GroupValidationError) {
            return response.status(400).send({ error: error.message });
        }
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        let chatList = [];
        try {
            const group = await getGroup(owner, id);
            if (group && Array.isArray(group.chats)) chatList = group.chats;
        } catch {
            // Best-effort diagnostics only.
        }
        console.error(`Error deleting group ${id}; group file and these chat files may need manual cleanup: ${chatList.join(', ')}`, error);
        return response.sendStatus(500);
    }
});

router.post('/delete-atomic', async (request, response) => {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).send({ error: 'Request body must be a JSON object.' });
    }

    const groupId = body.groupId ?? body.id;
    const undoable = body.undoable ?? true;
    if (typeof groupId !== 'string' || !groupId.trim()) {
        return response.status(400).send({ error: 'groupId is required.' });
    }
    if (typeof undoable !== 'boolean') {
        return response.status(400).send({ error: 'undoable must be a boolean.' });
    }

    try {
        const result = await deleteGroupAtomic(
            ownerFromRequest(request),
            { groupId, undoable, syncGate: false },
        );
        return response.send(result);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        if (error instanceof ConflictError) {
            return response.status(409).send({ code: error.code, details: error.details, error: error.code || error.message });
        }
        if (error instanceof TrashConflictError) {
            return response.status(409).send({
                code: error.code || 'restore_collision',
                conflicts: error.details?.conflicts,
                error: error.message,
            });
        }
        if (error instanceof GroupNotFoundError) {
            return response.status(404).send({ code: error.code, error: error.code });
        }
        if (error instanceof ChatValidationError) {
            return response.status(error.status).send({ code: error.code, error: error.code });
        }
        if (error instanceof TrashValidationError) {
            return response.status(400).send({ error: error.message });
        }
        console.error('Error atomically deleting group:', error);
        return response.status(500).send({ error: String(error?.message || error || 'internal_error') });
    }
});
