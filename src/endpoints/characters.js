import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';

import express from 'express';
import sanitize from 'sanitize-filename';
import _ from 'lodash';

import { CHARACTER_GROUP_IDS } from '../character-resource-view.js';
import { uploadAvatarMiddleware } from '../middleware/multerMonkeyPatch.js';
import {
    getCharacterFieldRepresentation,
    getCharacterFieldsDirectoryRepresentation,
    getCharacterGroupRepresentation,
    getCharacterGroupedFieldsDirectoryRepresentation,
} from '../characters/cache.js';
import {
    CharacterForbiddenError,
    CharacterInvalidResourceError,
    CharacterNotFoundError,
    CharacterValidationError,
} from '../characters/errors.js';
import {
    getCharacterChatsFolder,
} from '../characters/common.js';
import {
    batchDuplicateCharacters,
    bulkMergeCharacterAttributes,
    createCharacter,
    deleteCharacter,
    deleteCharactersBatch,
    deleteCharacterState,
    duplicateCharacter,
    editCharacter,
    editCharacterAttribute,
    editCharacterAvatar,
    exportCharacter,
    getCharacter,
    getCharacterResourceView,
    getCharacterRuntimeMeta,
    getCharacterSnapshot,
    getCharacterState,
    getCharacterStateBatch,
    getCharactersSnapshot,
    importCharacter,
    listCharacterChats,
    listCharacterStateNamespaces,
    mergeCharacterAttributes,
    patchCharacter,
    patchCharacterState,
    renameCharacter,
    renameCharacterAtomic,
    setCharacterState,
} from '../characters/service.js';
import { normalizeCharacterStateNamespace } from '../characters/state.js';
import { sendJsonResource, sendPrivateRepresentation, sendResourceReadError } from '../http-resource-cache.js';
import { isImagePixelLimitError } from '../media/image-limits.js';
import cacheBuster from '../middleware/cacheBuster.js';
import validateAvatarUrlMiddleware, { forbiddenRegExp, getFileNameValidationFunction } from '../middleware/validateFileName.js';
import {
    ConflictError,
    InvalidArgumentError,
    PatchMissingParentError,
    PatchTestFailedError,
    StorageReadOnlyError,
    UnreadableResourceError,
    UnsupportedPatchOpError,
} from '../storage/errors.js';
import { TrashConflictError, TrashValidationError } from '../trash/errors.js';
import { QuotaExceededError } from '../users/quota-middleware.js';
import { tryParse } from '../util.js';

export { getCharacterChatsFolder };
export const router = express.Router();

function ownerFromRequest(request) {
    return {
        handle: request.user.profile.handle,
        directories: request.user.directories,
    };
}

function getUploadPath(request) {
    return request.file ? path.join(request.file.destination, request.file.filename) : null;
}

function removeUploadedFile(uploadPath) {
    if (!uploadPath) return;
    try {
        fs.rmSync(uploadPath, { force: true });
    } catch (err) {
        console.warn('Failed to clean up uploaded file:', uploadPath, err);
    }
}

function isPayloadTooLargeError(err) {
    return isImagePixelLimitError(err)
        || err?.code === 'ZIP_ENTRY_TOO_LARGE'
        || err?.code === 'ZIP_TOTAL_TOO_LARGE'
        || err?.status === 413
        || err?.statusCode === 413;
}

function getQueryCharacterAvatar(request, response) {
    const handle = String(request.user?.profile?.handle || '');
    const requestedAccount = String(request.query?.account || '');
    if (!handle || requestedAccount !== handle) {
        sendResourceReadError(response, {
            code: 'forbidden',
            resource: 'characters',
            detail: 'Resource account does not match the authenticated account.',
            status: 403,
        });
        return null;
    }

    const avatar = request.query?.avatar ?? request.query?.avatar_url;
    if (typeof avatar !== 'string' || !avatar || avatar === '.' || avatar === '..' || forbiddenRegExp.test(avatar)) {
        sendResourceReadError(response, {
            code: 'invalid_args',
            resource: 'characters',
            detail: 'Expected a character avatar file name.',
            status: 400,
        });
        return null;
    }

    const charactersDirectory = path.resolve(request.user.directories.characters);
    const imagePath = path.resolve(charactersDirectory, avatar);
    if (path.dirname(imagePath) !== charactersDirectory) {
        sendResourceReadError(response, {
            code: 'invalid_args',
            resource: 'characters',
            detail: 'Character avatar escapes its directory.',
            status: 400,
        });
        return null;
    }
    return { handle, avatar, imagePath };
}

function handleResourceReadError(response, avatar, logLabel, error) {
    if (error instanceof CharacterNotFoundError) {
        return sendResourceReadError(response, { code: 'not_found', resource: `character:${avatar}`, status: 404 });
    }
    if (error instanceof CharacterInvalidResourceError) {
        return sendResourceReadError(response, { code: 'invalid_resource', resource: `character:${avatar}`, detail: error.message, status: 422 });
    }
    if (error instanceof CharacterValidationError) {
        return sendResourceReadError(response, { code: 'invalid_args', resource: `character:${avatar}`, detail: error.message, status: 400 });
    }
    console.error(logLabel, error);
    return sendResourceReadError(response, { code: 'read_failed', resource: `character:${avatar}`, detail: error.message, status: 500 });
}

function requireSanitizedStateTarget(request, response, { requireNamespace = true } = {}) {
    const avatarUrl = sanitize(String(request.body?.avatar_url || '').trim());
    if (!avatarUrl) {
        response.status(400).send({ error: 'Expected body.avatar_url string.' });
        return null;
    }
    if (!requireNamespace) {
        return { avatarUrl, namespace: '' };
    }
    let namespace;
    try {
        namespace = normalizeCharacterStateNamespace(request.body?.namespace);
    } catch (error) {
        if (error instanceof CharacterValidationError) {
            response.status(400).send({ error: error.message });
            return null;
        }
        throw error;
    }
    if (!namespace) {
        response.status(400).send({ error: 'Expected body.namespace string.' });
        return null;
    }
    return { avatarUrl, namespace };
}

router.post('/create', uploadAvatarMiddleware, getFileNameValidationFunction('file_name'), async function (request, response, next) {
    const uploadPath = getUploadPath(request);
    try {
        if (!request.body) return response.sendStatus(400);

        const { avatarName } = await createCharacter(ownerFromRequest(request), {
            body: request.body,
            avatarFilePath: uploadPath,
            crop: uploadPath ? tryParse(request.query.crop) : undefined,
            syncGate: false,
        });
        return response.send(avatarName);
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details });
        }
        if (err instanceof CharacterValidationError) {
            return response.status(400).send(err.message);
        }
        if (isPayloadTooLargeError(err)) {
            return response.status(413).send(err.message);
        }
        console.error(err);
        return response.status(500).send(`Failed to persist character data: ${err?.message || 'unknown write error'}`);
    } finally {
        removeUploadedFile(uploadPath);
    }
});

router.post('/rename', validateAvatarUrlMiddleware, async function (request, response, next) {
    if (!request.body?.avatar_url || !request.body?.new_name) {
        return response.sendStatus(400);
    }

    try {
        const result = await renameCharacter(ownerFromRequest(request), {
            avatarUrl: request.body.avatar_url,
            newName: request.body.new_name,
            syncGate: false,
        });
        return response.send(result);
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details });
        }
        if (err instanceof CharacterNotFoundError) {
            return response.sendStatus(404);
        }
        if (err instanceof CharacterValidationError) {
            return response.sendStatus(400);
        }
        console.error(err);
        return response.sendStatus(500);
    }
});

router.post('/rename-atomic', async function (request, response, next) {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).send({ error: 'Request body must be a JSON object.' });
    }

    const avatarUrl = body.avatarUrl ?? body.avatar_url;
    const newName = body.newName ?? body.new_name;
    const renameChats = body.renameChats ?? body.rename_chats ?? true;
    const renameSprites = body.renameSprites ?? body.rename_sprites ?? true;
    const previousDisplayName = body.previousDisplayName ?? body.previous_display_name ?? '';
    const renameChatFiles = body.renameChatFiles ?? body.rename_chat_files ?? false;
    const activeChat = body.activeChat ?? body.active_chat ?? '';

    if (typeof avatarUrl !== 'string' || !avatarUrl.trim() || typeof newName !== 'string' || !newName) {
        return response.status(400).send({ error: 'Both avatarUrl and newName are required.' });
    }
    for (const [flagName, flagVal] of [
        ['renameChats', renameChats],
        ['renameSprites', renameSprites],
        ['renameChatFiles', renameChatFiles],
    ]) {
        if (typeof flagVal !== 'boolean') {
            return response.status(400).send({ error: `${flagName} must be a boolean.` });
        }
    }
    if (typeof previousDisplayName !== 'string' || typeof activeChat !== 'string') {
        return response.status(400).send({ error: 'previousDisplayName and activeChat must be strings.' });
    }

    try {
        const result = await renameCharacterAtomic(ownerFromRequest(request), {
            avatarUrl,
            newName,
            renameChats,
            renameSprites,
            previousDisplayName,
            renameChatFiles,
            activeChat,
            syncGate: false,
        });
        return response.send(result);
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details, error: err.message });
        }
        if (err instanceof CharacterNotFoundError) {
            return response.status(404).send({ code: 'not_found', error: err.message });
        }
        if (err instanceof CharacterForbiddenError || err instanceof CharacterValidationError || err instanceof InvalidArgumentError) {
            return response.status(400).send({ error: err.message });
        }
        console.error(err);
        return response.status(500).send({ error: String(err?.message || err) });
    }
});

router.post('/patch', validateAvatarUrlMiddleware, async function (request, response, next) {
    if (typeof request.body?.avatar_url !== 'string' || !request.body.avatar_url
        || request.body.avatar_url === '.' || request.body.avatar_url === '..') {
        return response.status(400).send('Error: invalid avatar.');
    }

    try {
        const result = await patchCharacter(ownerFromRequest(request), {
            avatarUrl: request.body.avatar_url,
            operations: request.body.operations,
            syncGate: false,
        });
        return response.send(result);
    } catch (error) {
        if (error instanceof QuotaExceededError) {
            return response.status(413).json(error.toResponseBody());
        }
        if (error instanceof StorageReadOnlyError) {
            return next(error);
        }
        if (error instanceof ConflictError) {
            return response.status(409).send({ code: error.code, details: error.details });
        }
        if (error instanceof PatchTestFailedError || error instanceof PatchMissingParentError) {
            return response.status(409).send({ error: error.message });
        }
        if (error instanceof UnsupportedPatchOpError) {
            return response.status(400).send({ error: error.message });
        }
        if (error instanceof CharacterNotFoundError) {
            return response.status(404).send(`Error: ${error.message}`);
        }
        if (error instanceof CharacterValidationError) {
            return response.status(400).send(`Error: ${error.message}`);
        }
        console.error('An error occurred while patching character data.', error);
        return response.status(500).send({ error: String(error?.message || error) });
    }
});

router.post('/edit', uploadAvatarMiddleware, validateAvatarUrlMiddleware, async function (request, response, next) {
    const uploadPath = getUploadPath(request);
    try {
        if (!request.body) {
            console.warn('Error: no response body detected');
            return response.status(400).send('Error: no response body detected');
        }

        if (request.body.ch_name === '' || request.body.ch_name === undefined || request.body.ch_name === '.') {
            console.warn('Error: invalid name.');
            return response.status(400).send('Error: invalid name.');
        }

        await editCharacter(ownerFromRequest(request), {
            body: request.body,
            avatarFilePath: uploadPath,
            crop: uploadPath ? tryParse(request.query.crop) : undefined,
            syncGate: false,
        });
        if (uploadPath) {
            cacheBuster.bust(request, response);
        }
        return response.sendStatus(200);
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details });
        }
        if (err instanceof CharacterNotFoundError) {
            return response.status(404).send({ code: 'not_found', error: err.message });
        }
        if (err instanceof CharacterInvalidResourceError) {
            return response.status(422).send({ code: err.code || 'invalid_resource', error: err.message });
        }
        if (err instanceof CharacterValidationError) {
            return response.status(400).send(`Error: ${err.message}`);
        }
        if (isPayloadTooLargeError(err)) {
            return response.status(413).send(err.message);
        }
        console.error('An error occurred, character edit invalidated.', err);
        return response.status(500).send(`Character edit failed: ${String(err?.message || err)}`);
    } finally {
        removeUploadedFile(uploadPath);
    }
});

router.post('/edit-avatar', uploadAvatarMiddleware, validateAvatarUrlMiddleware, async function (request, response, next) {
    const uploadPath = getUploadPath(request);
    try {
        if (!request.file) {
            return response.status(400).send('Error: no file uploaded');
        }

        if (!request.body || !request.body.avatar_url) {
            return response.status(400).send('Error: no avatar_url in request body');
        }

        await editCharacterAvatar(ownerFromRequest(request), {
            avatarUrl: request.body.avatar_url,
            avatarFilePath: uploadPath,
            crop: tryParse(request.query.crop),
            syncGate: false,
        });
        cacheBuster.bust(request, response);
        return response.sendStatus(200);
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details });
        }
        if (err instanceof CharacterValidationError) {
            return response.status(400).send(`Error: ${err.message}`);
        }
        if (isPayloadTooLargeError(err)) {
            return response.status(413).send(err.message);
        }
        console.error('An error occurred while editing avatar', err);
        return response.status(500).send(`Failed to persist character data: ${err?.message || 'unknown write error'}`);
    } finally {
        removeUploadedFile(uploadPath);
    }
});

router.post('/edit-attribute', validateAvatarUrlMiddleware, async function (request, response, next) {
    if (!request.body) {
        console.warn('Error: no response body detected');
        return response.status(400).send('Error: no response body detected');
    }

    if (request.body.ch_name === '' || request.body.ch_name === undefined || request.body.ch_name === '.') {
        console.warn('Error: invalid name.');
        return response.status(400).send('Error: invalid name.');
    }

    if (request.body.field === 'json_data') {
        console.warn('Error: cannot edit json_data field.');
        return response.status(400).send('Error: cannot edit json_data field.');
    }

    try {
        await editCharacterAttribute(ownerFromRequest(request), {
            avatarUrl: request.body.avatar_url,
            chName: request.body.ch_name,
            field: request.body.field,
            value: request.body.value,
            syncGate: false,
        });
        return response.sendStatus(200);
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details });
        }
        if (err instanceof CharacterValidationError) {
            return response.status(400).send(`Error: ${err.message}`);
        }
        console.error('An error occurred, character edit invalidated.', err);
        return response.sendStatus(500);
    }
});

router.post('/merge-attributes', getFileNameValidationFunction('avatar'), async function (request, response, next) {
    try {
        if (Array.isArray(request.body?.avatars)) {
            const result = await bulkMergeCharacterAttributes(ownerFromRequest(request), {
                avatars: request.body.avatars,
                data: request.body.data,
                filter: request.body.filter,
                replacePaths: request.body.replacePaths,
                syncGate: false,
            });
            return response.send(result);
        }

        const result = await mergeCharacterAttributes(ownerFromRequest(request), {
            update: request.body,
            syncGate: false,
        });
        response.setHeader('X-Character-Version', result.version);
        return response.sendStatus(200);
    } catch (exception) {
        if (exception instanceof QuotaExceededError) {
            return response.status(413).json(exception.toResponseBody());
        }
        if (exception instanceof StorageReadOnlyError) {
            return next(exception);
        }
        if (exception instanceof ConflictError) {
            return response.status(409).send({ code: exception.code, details: exception.details });
        }
        if (exception instanceof InvalidArgumentError) {
            return response.status(400).send({ message: exception.message });
        }
        if (exception instanceof CharacterValidationError) {
            return response.status(400).send(
                exception.details !== undefined
                    ? { message: exception.message, error: exception.details }
                    : { message: exception.message },
            );
        }
        return response.status(500).send({ message: 'Unexpected error while saving character.', error: exception.toString() });
    }
});

router.post('/delete', validateAvatarUrlMiddleware, async function (request, response, next) {
    if (!request.body || !request.body.avatar_url) {
        return response.sendStatus(400);
    }

    try {
        await deleteCharacter(ownerFromRequest(request), {
            avatarUrl: request.body.avatar_url,
            deleteChats: request.body.delete_chats == true,
            skipAssetCascade: Boolean(request.body.skip_asset_cascade),
            syncGate: false,
        });
        return response.sendStatus(200);
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (err instanceof CharacterForbiddenError) {
            return response.sendStatus(403);
        }
        if (err instanceof CharacterNotFoundError || err instanceof CharacterValidationError) {
            return response.sendStatus(400);
        }
        console.error(err);
        return response.sendStatus(500);
    }
});

router.post('/delete-batch', async function (request, response, next) {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).send({ error: 'Request body must be a JSON object.' });
    }

    const {
        avatars,
        deleteChats = false,
        mediaPaths = [],
        skipAssetCascade = false,
        deleteLorebooks = [],
        onlyIfUnboundLorebooks = true,
        undoable = true,
    } = body;

    for (const [flagName, flagVal] of [
        ['deleteChats', deleteChats],
        ['skipAssetCascade', skipAssetCascade],
        ['onlyIfUnboundLorebooks', onlyIfUnboundLorebooks],
        ['undoable', undoable],
    ]) {
        if (typeof flagVal !== 'boolean') {
            return response.status(400).send({ error: `${flagName} must be a boolean.` });
        }
    }

    try {
        const result = await deleteCharactersBatch(ownerFromRequest(request), {
            avatars,
            deleteChats,
            mediaPaths,
            skipAssetCascade,
            deleteLorebooks,
            onlyIfUnboundLorebooks,
            undoable,
            syncGate: false,
        });
        return response.send(result);
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details, error: err.message });
        }
        if (err instanceof TrashConflictError) {
            return response.status(409).send({
                code: err.code || 'restore_collision',
                conflicts: err.details?.conflicts,
                error: err.message,
            });
        }
        if (err instanceof CharacterNotFoundError) {
            return response.status(404).send({ code: 'not_found', error: err.message });
        }
        if (err instanceof CharacterInvalidResourceError) {
            return response.status(422).send({ code: err.code || 'invalid_resource', error: err.message });
        }
        if (
            err instanceof CharacterForbiddenError
            || err instanceof CharacterValidationError
            || err instanceof TrashValidationError
            || err instanceof InvalidArgumentError
        ) {
            return response.status(400).send({ error: err.message });
        }
        console.error(err);
        return response.sendStatus(500);
    }
});

router.post('/all', async function (request, response) {
    try {
        return response.send(await getCharactersSnapshot(ownerFromRequest(request)));
    } catch (err) {
        console.error(err);
        const isRangeError = err instanceof RangeError;
        return response.status(500).send({ overflow: isRangeError, error: true });
    }
});

router.get('/fields', async function (request, response) {
    const target = getQueryCharacterAvatar(request, response);
    if (!target) return;
    try {
        const grouped = String(request.query?.mode ?? '') === 'grouped';
        const entry = await getCharacterResourceView(ownerFromRequest(request), target.avatar);
        const representation = grouped
            ? getCharacterGroupedFieldsDirectoryRepresentation(entry, target.handle, target.avatar)
            : getCharacterFieldsDirectoryRepresentation(entry, target.handle, target.avatar);
        return sendPrivateRepresentation(request, response, representation);
    } catch (error) {
        return handleResourceReadError(response, target.avatar, 'Error reading character fields:', error);
    }
});

router.get('/group', async function (request, response) {
    const target = getQueryCharacterAvatar(request, response);
    if (!target) return;
    const groupId = String(request.query?.group ?? '');
    if (!CHARACTER_GROUP_IDS.includes(groupId)) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: `character:${target.avatar}:group`,
            detail: `Invalid character group: ${groupId}`,
            status: 400,
        });
    }
    try {
        const entry = await getCharacterResourceView(ownerFromRequest(request), target.avatar);
        const representation = getCharacterGroupRepresentation(entry, target.handle, target.avatar, groupId);
        if (!representation) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: `character:${target.avatar}:group:${groupId}`,
                detail: groupId,
                status: 404,
            });
        }
        return sendPrivateRepresentation(request, response, representation);
    } catch (error) {
        return handleResourceReadError(response, target.avatar, 'Error reading character group:', error);
    }
});

router.get('/field', async function (request, response) {
    const target = getQueryCharacterAvatar(request, response);
    if (!target) return;
    const fieldPath = String(request.query?.path || '');
    if (!fieldPath.startsWith('/')) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: `character:${target.avatar}:field`,
            detail: 'Expected a field path, not a container path.',
            status: 400,
        });
    }
    try {
        const entry = await getCharacterResourceView(ownerFromRequest(request), target.avatar);
        if (!entry.view.values.has(fieldPath)) {
            const isContainer = entry.view.fields.some(candidate => candidate.startsWith(`${fieldPath}/`));
            return sendResourceReadError(response, {
                code: isContainer ? 'invalid_args' : 'not_found',
                resource: `character:${target.avatar}:field`,
                detail: fieldPath,
                status: isContainer ? 400 : 404,
            });
        }
        const representation = getCharacterFieldRepresentation(entry, target.handle, target.avatar, fieldPath);
        return sendPrivateRepresentation(request, response, representation);
    } catch (error) {
        return handleResourceReadError(response, target.avatar, 'Error reading character field:', error);
    }
});

router.get('/meta', async function (request, response) {
    const target = getQueryCharacterAvatar(request, response);
    if (!target) return;
    try {
        const meta = await getCharacterRuntimeMeta(ownerFromRequest(request), target.avatar);
        return sendJsonResource(request, response, {
            resource: `character:${target.avatar}:meta`,
            value: meta,
        });
    } catch (error) {
        return handleResourceReadError(response, target.avatar, 'Error reading character runtime meta:', error);
    }
});

router.get('/all', async function (request, response) {
    const handle = String(request.user?.profile?.handle || '');
    if (!handle || String(request.query?.account || '') !== handle) {
        return sendResourceReadError(response, { code: 'forbidden', resource: 'characters', status: 403 });
    }
    try {
        const charactersSnapshot = await getCharactersSnapshot(ownerFromRequest(request));
        return sendJsonResource(request, response, {
            resource: 'characters:all',
            value: charactersSnapshot,
        });
    } catch (error) {
        console.error('Error reading character list:', error);
        return sendResourceReadError(response, { code: 'read_failed', resource: 'characters:all', detail: error.message, status: 500 });
    }
});

router.post('/get', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body) return response.sendStatus(400);
        const data = await getCharacter(ownerFromRequest(request), request.body.avatar_url);
        return response.send(data);
    } catch (err) {
        if (err instanceof CharacterNotFoundError) {
            return response.sendStatus(404);
        }
        if (err instanceof CharacterInvalidResourceError) {
            return response.status(422).send({ code: err.code || 'invalid_resource', error: err.message });
        }
        if (err instanceof CharacterValidationError) {
            return response.sendStatus(400);
        }
        console.error(err);
        return response.sendStatus(500);
    }
});

router.post('/snapshot', validateAvatarUrlMiddleware, async function (request, response) {
    const target = requireSanitizedStateTarget(request, response, { requireNamespace: false });
    if (!target) return;
    try {
        const snapshot = await getCharacterSnapshot(ownerFromRequest(request), target.avatarUrl);
        return response.send({ ok: true, ...snapshot });
    } catch (error) {
        if (error instanceof CharacterNotFoundError) {
            return response.sendStatus(404);
        }
        if (error instanceof CharacterInvalidResourceError) {
            return response.status(422).send({ code: error.code || 'invalid_resource', error: error.message });
        }
        if (error instanceof CharacterValidationError) {
            return response.status(400).send({ error: error.message });
        }
        console.error('Error creating character snapshot:', error);
        return response.status(500).send({ error: true });
    }
});

router.get('/state/get', async function (request, response) {
    const target = getQueryCharacterAvatar(request, response);
    if (!target) return;
    let namespace;
    try {
        namespace = normalizeCharacterStateNamespace(request.query?.namespace);
    } catch (error) {
        if (error instanceof CharacterValidationError) {
            return sendResourceReadError(response, {
                code: 'invalid_args',
                resource: `character-state:${target.avatar}:`,
                detail: error.message,
                status: 400,
            });
        }
        throw error;
    }
    if (!namespace) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: `character-state:${target.avatar}:`,
            detail: 'Expected a state namespace.',
            status: 400,
        });
    }
    const resource = `character-state:${target.avatar}:${namespace}`;
    try {
        const data = await getCharacterState(ownerFromRequest(request), target.avatar, namespace);
        return sendJsonResource(request, response, { resource, value: { ok: true, data } });
    } catch (error) {
        if (error instanceof CharacterInvalidResourceError || error instanceof UnreadableResourceError) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource,
                detail: error.message,
                status: 422,
            });
        }
        if (error instanceof CharacterValidationError) {
            return sendResourceReadError(response, {
                code: 'invalid_args',
                resource,
                detail: error.message,
                status: 400,
            });
        }
        console.error('Error reading character state sidecar:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource,
            detail: error.message,
            status: 500,
        });
    }
});

router.post('/state/get', validateAvatarUrlMiddleware, async function (request, response) {
    const target = requireSanitizedStateTarget(request, response);
    if (!target) return;
    try {
        const data = await getCharacterState(ownerFromRequest(request), target.avatarUrl, target.namespace);
        return response.send({ ok: true, data });
    } catch (error) {
        if (error instanceof CharacterInvalidResourceError || error instanceof UnreadableResourceError) {
            return response.status(422).send({ code: 'invalid_resource', error: error.message });
        }
        if (error instanceof CharacterValidationError) {
            return response.status(400).send({ error: error.message });
        }
        console.error('Error reading character state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/list', validateAvatarUrlMiddleware, async function (request, response) {
    const target = requireSanitizedStateTarget(request, response, { requireNamespace: false });
    if (!target) return;
    try {
        const namespaces = await listCharacterStateNamespaces(ownerFromRequest(request), {
            avatarUrl: target.avatarUrl,
        });
        return response.send({ ok: true, namespaces });
    } catch (error) {
        if (error instanceof CharacterValidationError) {
            return response.status(400).send({ error: error.message });
        }
        console.error('Error listing character state sidecars:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/get-batch', validateAvatarUrlMiddleware, async function (request, response) {
    const target = requireSanitizedStateTarget(request, response, { requireNamespace: false });
    if (!target) return;
    try {
        const rawNamespaces = Array.isArray(request.body?.namespaces) ? request.body.namespaces : [];
        const seen = new Set();
        const normalized = [];
        for (const ns of rawNamespaces) {
            const n = normalizeCharacterStateNamespace(ns);
            if (!n || seen.has(n)) continue;
            seen.add(n);
            normalized.push(n);
        }
        if (normalized.length === 0) {
            throw new CharacterValidationError('Expected namespaces to be a non-empty array of strings.');
        }

        const owner = ownerFromRequest(request);
        const loaded = await getCharacterStateBatch(owner, target.avatarUrl, normalized);
        const data = {};
        for (const ns of normalized) {
            data[ns] = Object.prototype.hasOwnProperty.call(loaded, ns) ? loaded[ns] : null;
        }
        return response.send({ ok: true, data });
    } catch (error) {
        if (error instanceof CharacterValidationError) {
            return response.status(400).send({ error: error.message });
        }
        console.error('Error reading character state sidecars:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/set', validateAvatarUrlMiddleware, async function (request, response, next) {
    const target = requireSanitizedStateTarget(request, response);
    if (!target) return;
    const state = request.body?.data;
    if (!_.isObjectLike(state) || Array.isArray(state)) {
        return response.status(400).send({ error: 'Expected body.data object.' });
    }
    try {
        await setCharacterState(ownerFromRequest(request), {
            avatarUrl: target.avatarUrl,
            namespace: target.namespace,
            data: state,
            syncGate: false,
        });
        return response.send({ ok: true });
    } catch (error) {
        if (error instanceof QuotaExceededError) {
            return response.status(413).json(error.toResponseBody());
        }
        if (error instanceof StorageReadOnlyError) {
            return next(error);
        }
        if (error instanceof CharacterNotFoundError) {
            return response.status(404).send({ error: 'Character not found.' });
        }
        if (error instanceof CharacterValidationError) {
            return response.status(400).send({ error: error.message });
        }
        console.error('Error writing character state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/patch', validateAvatarUrlMiddleware, async function (request, response, next) {
    const target = requireSanitizedStateTarget(request, response);
    if (!target) return;
    const operations = Array.isArray(request.body?.operations)
        ? request.body.operations
        : (_.isObjectLike(request.body?.operation) ? [request.body.operation] : []);
    if (operations.length === 0) {
        return response.status(400).send({ error: 'No character state patch operations found. Expected body.operations or body.operation.' });
    }

    try {
        const result = await patchCharacterState(ownerFromRequest(request), {
            avatarUrl: target.avatarUrl,
            namespace: target.namespace,
            operations,
            syncGate: false,
        });
        return response.send({
            ok: true,
            applied: result.applied,
            created: result.created,
        });
    } catch (error) {
        if (error instanceof QuotaExceededError) {
            return response.status(413).json(error.toResponseBody());
        }
        if (error instanceof StorageReadOnlyError) {
            return next(error);
        }
        if (error instanceof PatchTestFailedError || error instanceof PatchMissingParentError) {
            return response.status(409).send({ error: 'Character state patch conflict.' });
        }
        if (error instanceof UnsupportedPatchOpError) {
            return response.status(400).send({ error: 'Invalid character state patch payload.' });
        }
        if (error instanceof CharacterNotFoundError) {
            return response.status(404).send({ error: 'Character not found.' });
        }
        if (error instanceof CharacterValidationError) {
            return response.status(400).send({ error: error.message });
        }
        console.error('Error patching character state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/delete', validateAvatarUrlMiddleware, async function (request, response, next) {
    const target = requireSanitizedStateTarget(request, response);
    if (!target) return;
    try {
        const { deleted } = await deleteCharacterState(ownerFromRequest(request), {
            avatarUrl: target.avatarUrl,
            namespace: target.namespace,
            syncGate: false,
        });
        return response.send({ ok: true, deleted });
    } catch (error) {
        if (error instanceof QuotaExceededError) {
            return response.status(413).json(error.toResponseBody());
        }
        if (error instanceof StorageReadOnlyError) {
            return next(error);
        }
        if (error instanceof CharacterValidationError) {
            return response.status(400).send({ error: error.message });
        }
        console.error('Error deleting character state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/chats', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body) return response.sendStatus(400);
        const chats = await listCharacterChats(ownerFromRequest(request), request.body.avatar_url, {
            simple: Boolean(request.body.simple),
            metadata: Boolean(request.body.metadata),
        });
        return response.send(chats);
    } catch (error) {
        if (error instanceof CharacterValidationError) {
            return response.sendStatus(400);
        }
        console.error(error);
        return response.status(500).send({ error: true });
    }
});

router.post('/import', uploadAvatarMiddleware, async function (request, response, next) {
    const uploadPath = getUploadPath(request);
    try {
        if (!request.body || !request.file) return response.sendStatus(400);

        const { fileName } = await importCharacter(ownerFromRequest(request), {
            filePath: uploadPath,
            format: request.body.file_type,
            preservedName: request.body.preserved_name,
            preservedChat: request.body.preserved_chat,
            userName: request.body.user_name,
            syncGate: false,
        });
        return response.send({ file_name: fileName });
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details });
        }
        if (err instanceof CharacterValidationError && err.code === 'import_empty') {
            console.warn('Failed to import character');
            return response.sendStatus(400);
        }
        if (err instanceof CharacterValidationError) {
            return response.status(400).send({ error: true, message: err.message });
        }
        if (isPayloadTooLargeError(err)) {
            return response.status(413).send({ error: true, message: err.message });
        }
        console.error(err);
        return response.status(500).send({ error: true });
    } finally {
        removeUploadedFile(uploadPath);
    }
});

router.post('/duplicate', validateAvatarUrlMiddleware, async function (request, response, next) {
    try {
        if (!request.body?.avatar_url) {
            console.warn('avatar URL not found in request body');
            console.debug(request.body);
            return response.sendStatus(400);
        }
        const avatarUrl = sanitize(String(request.body.avatar_url));
        if (!avatarUrl) {
            return response.sendStatus(400);
        }
        const result = await duplicateCharacter(ownerFromRequest(request), {
            avatarUrl,
            syncGate: false,
        });
        return response.send(result);
    } catch (error) {
        if (error instanceof QuotaExceededError) {
            return response.status(413).json(error.toResponseBody());
        }
        if (error instanceof StorageReadOnlyError) {
            return next(error);
        }
        if (error instanceof ConflictError) {
            return response.status(409).send({ code: error.code, details: error.details });
        }
        if (error instanceof CharacterNotFoundError) {
            return response.sendStatus(404);
        }
        if (error instanceof CharacterValidationError) {
            return response.sendStatus(400);
        }
        console.error(error);
        return response.status(500).send({ error: true });
    }
});

router.post('/batch-favorite', async function (request, response, next) {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).send({ error: 'Request body must be a JSON object.' });
    }

    const { avatars, fav } = body;
    if (!Array.isArray(avatars) || avatars.length === 0) {
        return response.status(400).send({ error: 'avatars must be a non-empty array.' });
    }
    if (typeof fav !== 'boolean') {
        return response.status(400).send({ error: 'fav must be a boolean.' });
    }

    const seen = new Set();
    const uniqueAvatars = [];
    for (const raw of avatars) {
        if (typeof raw !== 'string' || !raw.trim()) {
            return response.status(400).send({ error: 'Each avatar entry must be a non-empty string.' });
        }
        if (!seen.has(raw)) {
            seen.add(raw);
            uniqueAvatars.push(raw);
        }
    }

    try {
        const result = await bulkMergeCharacterAttributes(ownerFromRequest(request), {
            avatars: uniqueAvatars,
            data: { data: { extensions: { fav } } },
            syncGate: false,
        });
        return response.send({
            ok: true,
            fav,
            ...result,
        });
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details, error: err.message });
        }
        if (err instanceof CharacterForbiddenError || err instanceof CharacterValidationError || err instanceof InvalidArgumentError) {
            return response.status(400).send({ error: err.message });
        }
        console.error(err);
        return response.status(500).send({ error: String(err?.message || err) });
    }
});

router.post('/batch-duplicate', async function (request, response, next) {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).send({ error: 'Request body must be a JSON object.' });
    }

    const { avatars } = body;
    if (!Array.isArray(avatars) || avatars.length === 0) {
        return response.status(400).send({ error: 'avatars must be a non-empty array.' });
    }

    try {
        const result = await batchDuplicateCharacters(ownerFromRequest(request), {
            avatars,
            syncGate: false,
        });
        return response.send(result);
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details, error: err.message });
        }
        if (err instanceof CharacterForbiddenError || err instanceof CharacterValidationError || err instanceof InvalidArgumentError) {
            return response.status(400).send({ error: err.message });
        }
        console.error(err);
        return response.status(500).send({ error: String(err?.message || err) });
    }
});

router.post('/export', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body?.format || !request.body?.avatar_url) {
            return response.sendStatus(400);
        }
        const avatarUrl = sanitize(String(request.body.avatar_url));
        if (!avatarUrl) {
            return response.sendStatus(400);
        }

        const result = await exportCharacter(ownerFromRequest(request), avatarUrl, {
            format: request.body.format,
            ...(request.body.cardSpec !== undefined ? { cardSpec: request.body.cardSpec } : {}),
            includeSkills: request.body.includeSkills === true,
        });
        if (result.warnings.length > 0) {
            const payload = JSON.stringify(result.warnings);
            response.setHeader('X-Luker-Export-Warning', Buffer.from(payload, 'utf8').toString('base64'));
            response.setHeader('Access-Control-Expose-Headers', 'X-Luker-Export-Warning');
        }
        if (result.format === 'png') {
            response.setHeader('Content-Type', result.contentType);
            response.setHeader('Content-Disposition', `attachment; filename="${encodeURI(result.fileName)}"`);
            return response.send(result.buffer);
        }
        return response.type('json').send(result.json);
    } catch (err) {
        if (err instanceof CharacterNotFoundError) {
            return response.sendStatus(404);
        }
        if (err instanceof CharacterValidationError) {
            return response.sendStatus(400);
        }
        console.error('Character export failed', err);
        return response.sendStatus(500);
    }
});
