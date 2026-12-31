import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import sanitize from 'sanitize-filename';
import _ from 'lodash';

import validateAvatarUrlMiddleware from '../middleware/validateFileName.js';
import { uploadAvatarMiddleware } from '../middleware/multerMonkeyPatch.js';
import { QuotaExceededError } from '../users/quota-middleware.js';
import {
    acknowledgePersistedTasksById,
} from '../luker-dispatch/chat-persistence.js';
import { isPathUnderParent } from '../util.js';
import { createDownloadTicketStore } from '../download-tickets.js';
import { ConflictError, InvalidArgumentError, NotFoundError, StorageReadOnlyError, UnreadableResourceError } from '../storage/errors.js';
import { TrashConflictError, TrashValidationError } from '../trash/errors.js';
import { assertSafeRepoName, stripJsonlExt } from '../storage/name-validation.js';
import { sendJsonResource, sendResourceReadError } from '../http-resource-cache.js';
import {
    ChatIntegrityConflictError,
    ChatPatchConflictError,
    ChatPatchValidationError,
    ChatValidationError,
} from '../chats/errors.js';
import { isChatIntegrityCheckEnabled } from '../chats/backups.js';
import { removeInjectFilters } from '../chats/importers.js';
import {
    isChatMessageLike,
    normalizeChatStateNamespace,
    patchOperationsTouchMessageContent,
    resolveAvatarDirectoryName,
    withEmbeddedIntegrity,
} from '../chats/transforms.js';
import {
    appendMessages,
    branchChatAtomic,
    convertSoloChatToGroup,
    deleteChat,
    deleteChatAtomic,
    deleteChatState,
    exportChat,
    getChat,
    getChatState,
    getChatStateBatch,
    getChatSummary,
    getRecentChats,
    importCharacterChats,
    importGroupChat,
    listChatStateNamespaces,
    listGroupChats,
    mergeChats,
    patchChatState,
    patchMessages,
    patchMetadata,
    renameCharacterChats,
    renameChat,
    renameChatAtomic,
    saveChat,
    searchChats,
    splitChat,
    updateMetadata,
} from '../chats/service.js';
import { GroupNotFoundError, GroupValidationError } from '../groups/errors.js';
import { saveGroupChatAndRegister } from '../groups/service.js';

export { removeInjectFilters };
export const router = express.Router();

// Reasons the rename route reports to the client. The frontend turns them into
// a visible explanation instead of a blanket "not renamed" popup, so each
// refusal at this route must name its cause.
const RENAME_CONFLICT_REASONS = {
    rename_target_exists: 'target_name_exists',
    rename_source_changed: 'source_changed',
};

function chatRenameConflictReason(code) {
    return RENAME_CONFLICT_REASONS[code] || String(code || 'conflict');
}

function ownerFromRequest(request) {
    return {
        handle: request.user.profile.handle,
        directories: request.user.directories,
        profile: request.user.profile,
    };
}

function characterTarget(body) {
    return {
        isGroup: false,
        avatarUrl: body?.avatar_url,
        fileName: body?.file_name,
    };
}

function groupTarget(body) {
    return {
        isGroup: true,
        id: body?.id,
    };
}

function stateTargetFromBody(target) {
    if (target?.is_group) {
        return { isGroup: true, id: target?.id };
    }
    return {
        isGroup: false,
        avatarUrl: target?.avatar_url,
        fileName: target?.file_name,
    };
}

function extractMessages(body) {
    if (Array.isArray(body?.messages)) {
        return body.messages;
    }
    if (_.isObjectLike(body?.message)) {
        return [body.message];
    }
    return [];
}

function extractOperations(body) {
    if (Array.isArray(body?.operations)) {
        return body.operations;
    }
    if (_.isObjectLike(body?.operations)) {
        return [body.operations];
    }
    if (_.isObjectLike(body?.operation)) {
        return [body.operation];
    }
    return [];
}

function extractMetadataPatchIntegrity(body) {
    if (typeof body?.integrity === 'string') {
        return body.integrity;
    }
    if (typeof body?.expected_integrity === 'string') {
        return body.expected_integrity;
    }
    return null;
}

function isCharacterPathSafe(request, charDir, fileName = '') {
    const chatsDir = request.user?.directories?.chats;
    if (!chatsDir) {
        return true;
    }
    const targetPath = fileName
        ? path.join(chatsDir, charDir, fileName)
        : path.join(chatsDir, charDir);
    return isPathUnderParent(chatsDir, targetPath);
}

function readUploadedTempFile(file) {
    const pathToUpload = path.join(file.destination, file.filename);
    try {
        return fs.readFileSync(pathToUpload, 'utf8');
    } finally {
        try {
            fs.unlinkSync(pathToUpload);
        } catch {
            /* best-effort multer cleanup */
        }
    }
}

function isRfc6902TestOperation(value) {
    return _.isObjectLike(value)
        && !Array.isArray(value)
        && !isChatMessageLike(value)
        && typeof value.op === 'string'
        && value.op.trim().toLowerCase() === 'test'
        && (value.path === undefined || value.path === null || typeof value.path === 'string');
}

function collectLukerGenerationIds(rootValue, generationIds = new Set()) {
    const seen = new WeakSet();
    const stack = [rootValue];
    while (stack.length > 0) {
        const value = stack.pop();
        if (value === null || value === undefined || typeof value !== 'object' || isRfc6902TestOperation(value)) {
            continue;
        }
        if (seen.has(value)) {
            continue;
        }
        seen.add(value);

        const generationId = String(value?.extra?.luker_generation_id || '').trim();
        if (generationId) {
            generationIds.add(generationId);
        }

        if (Array.isArray(value)) {
            for (const item of value) {
                if (item && typeof item === 'object') {
                    stack.push(item);
                }
            }
            continue;
        }

        if (!_.isObjectLike(value) || isChatMessageLike(value)) {
            continue;
        }

        for (const nestedValue of Object.values(value)) {
            if (nestedValue && typeof nestedValue === 'object') {
                stack.push(nestedValue);
            }
        }
    }

    return generationIds;
}

function acknowledgeGenerationIdsFromValue(request, value, { includeBodyGenerationId = true } = {}) {
    const generationIds = collectLukerGenerationIds(value);
    if (includeBodyGenerationId) {
        const bodyGenerationId = typeof request?.body?.luker_generation_id === 'string'
            ? request.body.luker_generation_id.trim()
            : '';
        if (bodyGenerationId) {
            generationIds.add(bodyGenerationId);
        }
        if (Array.isArray(request?.body?.luker_generation_ids)) {
            for (const rawId of request.body.luker_generation_ids) {
                const normalized = typeof rawId === 'string' ? rawId.trim() : '';
                if (normalized) {
                    generationIds.add(normalized);
                }
            }
        }
    }
    const ids = Array.from(generationIds);
    if (ids.length === 0) {
        return [];
    }
    return acknowledgePersistedTasksById(request, ids);
}

function sendIntegrityConflict(response, error) {
    console.warn(error.message);
    return response.status(409).send({
        error: 'integrity',
        current_integrity: typeof error?.currentIntegrity === 'string' ? error.currentIntegrity : '',
    });
}

function handleChatWriteError(response, error, {
    patchConflictMessage = 'Chat patch conflict.',
    patchValidationMessage = 'Invalid chat patch payload.',
    notFoundMessage = null,
} = {}) {
    if (error instanceof ChatIntegrityConflictError) {
        return sendIntegrityConflict(response, error);
    }
    if (error instanceof ChatPatchConflictError) {
        return response.status(409).send({ error: patchConflictMessage });
    }
    if (error instanceof ChatPatchValidationError) {
        return response.status(400).send({ error: patchValidationMessage });
    }
    if (error instanceof ChatValidationError) {
        if (notFoundMessage && error.code === 'chat_not_found') {
            return response.status(error.status).send({ error: notFoundMessage });
        }
        return response.status(error.status).send({ error: error.code });
    }
    if (error instanceof GroupNotFoundError || error instanceof GroupValidationError) {
        return response.status(error.status).send({ error: error.code });
    }
    if (error instanceof InvalidArgumentError) {
        return response.status(400).send({ error: error.message });
    }
    if (error instanceof QuotaExceededError) {
        return response.status(413).json(error.toResponseBody());
    }
    if (error instanceof StorageReadOnlyError) {
        return response.status(503).send({ error: 'storage_read_only', message: error.message });
    }
    console.error(error);
    return response.status(500).send({ error: 'An error has occurred, see the console logs for more information.' });
}

function handleChatGetError(response, error) {
    if (error instanceof ChatValidationError) {
        return response.status(error.status).send({ error: error.code });
    }
    console.error(error);
    // UnreadableResourceError and unexpected read failures both return 500 { corrupted: true }.
    return response.status(500).send({ corrupted: true });
}

function handleMergeSplitError(response, error, routeLabel) {
    if (error instanceof QuotaExceededError) {
        return response.status(413).json(error.toResponseBody());
    }
    if (Array.isArray(error?.partialWrites) && error.partialWrites.length > 0) {
        console.error(`${routeLabel} partial failure`, error);
        return response.status(500).send({
            ok: false,
            partial_writes: error.partialWrites,
            error: error.message,
        });
    }
    if (error instanceof ChatValidationError) {
        return response.status(error.status).send({ ok: false, error: error.code });
    }
    if (error instanceof ConflictError && (error.code === 'target_name_exhausted' || error.message === 'target_name_exhausted')) {
        return response.status(409).send({ ok: false, error: 'target_name_exhausted' });
    }
    if (error instanceof StorageReadOnlyError) {
        return response.status(503).send({ error: 'storage_read_only', message: error.message });
    }
    console.error(routeLabel, error);
    return response.sendStatus(500);
}

function handleStateError(response, error, logLabel, {
    patchConflictMessage = 'Chat state patch conflict.',
    patchValidationMessage = 'Invalid chat state patch payload.',
} = {}) {
    if (error instanceof ChatValidationError) {
        if (error.code === 'invalid_target') {
            return response.status(400).send({ error: 'Invalid state target payload.' });
        }
        if (error.code === 'invalid_namespace') {
            return response.status(400).send({ error: 'Expected body.namespace string.' });
        }
        if (error.code === 'invalid_namespaces') {
            return response.status(400).send({ error: 'Expected body.namespaces array.' });
        }
        return response.status(error.status).send({ error: error.code });
    }
    if (error instanceof ChatPatchConflictError) {
        return response.status(409).send({ error: patchConflictMessage });
    }
    if (error instanceof ChatPatchValidationError) {
        return response.status(400).send({ error: patchValidationMessage });
    }
    if (error instanceof NotFoundError) {
        return response.status(404).send({ error: 'chat_not_found' });
    }
    if (error instanceof UnreadableResourceError) {
        return response.status(422).send({ code: 'invalid_resource', error: error.message || 'Chat state document is not valid JSON.' });
    }
    if (error instanceof QuotaExceededError) {
        return response.status(413).json(error.toResponseBody());
    }
    if (error instanceof StorageReadOnlyError) {
        return response.status(503).send({ error: 'storage_read_only', message: error.message });
    }
    console.error(logLabel, error);
    return response.status(500).send({ error: true });
}

function handleAtomicLifecycleError(response, error, logLabel) {
    if (error instanceof QuotaExceededError) {
        return response.status(413).json(error.toResponseBody());
    }
    if (error instanceof StorageReadOnlyError) {
        return response.status(503).send({ error: 'storage_read_only', message: error.message });
    }
    if (error instanceof ChatIntegrityConflictError) {
        return sendIntegrityConflict(response, error);
    }
    if (error instanceof ConflictError) {
        return response.status(409).send({
            code: error.code,
            details: error.details,
            error: error.code || error.message,
        });
    }
    if (error instanceof TrashConflictError) {
        return response.status(409).send({
            code: error.code || 'restore_collision',
            conflicts: error.details?.conflicts,
            error: error.message,
        });
    }
    if (error instanceof ChatValidationError) {
        return response.status(error.status).send({ code: error.code, error: error.code });
    }
    if (error instanceof TrashValidationError || error instanceof InvalidArgumentError) {
        return response.status(400).send({ error: error.message });
    }
    console.error(logLabel, error);
    return response.status(500).send({ error: String(error?.message || error || 'internal_error') });
}

function parseDeleteAtomicCommonFields(body) {
    const mediaPaths = body.mediaPaths ?? body.media_paths ?? [];
    const deleteLorebook = body.deleteLorebook ?? body.delete_lorebook ?? '';
    const deleteLorebooks = body.deleteLorebooks ?? body.delete_lorebooks;
    const selectFallbackChat = body.selectFallbackChat ?? body.select_fallback_chat ?? false;
    const undoable = body.undoable ?? true;

    if (!Array.isArray(mediaPaths) || mediaPaths.some((p) => typeof p !== 'string')) {
        return { error: 'mediaPaths must be an array of strings.' };
    }
    if (deleteLorebook !== null && deleteLorebook !== undefined && typeof deleteLorebook !== 'string') {
        return { error: 'deleteLorebook must be a string.' };
    }
    if (deleteLorebooks !== null && deleteLorebooks !== undefined
        && (!Array.isArray(deleteLorebooks) || deleteLorebooks.some((n) => typeof n !== 'string'))) {
        return { error: 'deleteLorebooks must be an array of strings.' };
    }
    if (typeof selectFallbackChat !== 'boolean') {
        return { error: 'selectFallbackChat must be a boolean.' };
    }
    if (typeof undoable !== 'boolean') {
        return { error: 'undoable must be a boolean.' };
    }
    return {
        mediaPaths,
        deleteLorebook: deleteLorebook ?? '',
        deleteLorebooks: deleteLorebooks ?? [],
        selectFallbackChat,
        undoable,
    };
}

function chatStateTargetFromQuery(query) {
    const isGroupValue = String(query?.is_group ?? '');
    if (isGroupValue !== 'true' && isGroupValue !== 'false') {
        return null;
    }
    return {
        is_group: isGroupValue === 'true',
        id: query?.id,
        avatar_url: query?.avatar_url,
        file_name: query?.file_name,
        char_name: query?.char_name,
    };
}

router.post('/save', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const cardName = resolveAvatarDirectoryName(request.body?.avatar_url);
        const fileNameKey = stripJsonlExt(request.body?.file_name);
        assertSafeRepoName(fileNameKey, { field: 'file_name', extension: '.jsonl' });
        if (!isCharacterPathSafe(request, cardName, sanitize(`${fileNameKey}.jsonl`))) {
            return response.sendStatus(400);
        }

        const chatData = request.body?.chat;
        if (!Array.isArray(chatData)) {
            return response.status(400).send({ error: 'The request\'s body.chat is not an array.' });
        }

        const { integrity } = await saveChat(
            ownerFromRequest(request),
            characterTarget(request.body),
            {
                chatData,
                force: Boolean(request.body?.force),
                isNewChat: Boolean(request.body?.new_chat),
                checkIntegrity: isChatIntegrityCheckEnabled(),
                allowHeaderless: false,
                incomingGenerationId: typeof request.body?.luker_generation_id === 'string' ? request.body.luker_generation_id : '',
                syncGate: false,
            },
        );

        acknowledgeGenerationIdsFromValue(request, chatData);
        return response.send({ ok: true, integrity });
    } catch (error) {
        return handleChatWriteError(response, error);
    }
});

router.post('/merge', validateAvatarUrlMiddleware, async (request, response) => {
    try {
        if (!request.body || typeof request.body !== 'object') {
            return response.sendStatus(400);
        }
        const { avatar_url: avatarUrl, segments, target_name: desiredName } = request.body;
        if (!avatarUrl || !Array.isArray(segments) || !desiredName) {
            return response.sendStatus(400);
        }

        const result = await mergeChats(ownerFromRequest(request), {
            isGroup: false,
            charDir: resolveAvatarDirectoryName(avatarUrl),
            avatarUrl,
            segments,
            targetName: desiredName,
            syncGate: false,
        });
        return response.send({ ok: true, new_chat: result });
    } catch (error) {
        return handleMergeSplitError(response, error, 'POST /merge');
    }
});

router.post('/split', validateAvatarUrlMiddleware, async (request, response) => {
    try {
        if (!request.body || typeof request.body !== 'object') {
            return response.sendStatus(400);
        }
        const { avatar_url: avatarUrl, source_file_name: sourceFileName, split_points: splitPoints, target_names: targetNames } = request.body;
        if (!avatarUrl || !sourceFileName || !Array.isArray(splitPoints)) {
            return response.sendStatus(400);
        }

        const { new_chats } = await splitChat(ownerFromRequest(request), {
            isGroup: false,
            charDir: resolveAvatarDirectoryName(avatarUrl),
            avatarUrl,
            sourceName: sourceFileName,
            splitPoints,
            targetNames,
            syncGate: false,
        });
        return response.send({ ok: true, new_chats });
    } catch (error) {
        return handleMergeSplitError(response, error, 'POST /split');
    }
});

function parseExpectedMessageCount(raw) {
    if (raw === null || raw === undefined || raw === '') {
        return null;
    }
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseExpectedTailMessage(body) {
    if (!body || typeof body !== 'object' || !Object.hasOwn(body, 'expected_tail_message')) {
        return undefined;
    }
    const raw = body.expected_tail_message;
    if (raw === null) {
        return null;
    }
    return (_.isObjectLike(raw) && !Array.isArray(raw)) ? raw : undefined;
}

router.post('/append', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const messages = extractMessages(request.body);
        if (messages.length === 0) {
            return response.status(400).send({ error: 'No message payload found. Expected body.messages or body.message.' });
        }

        const result = await appendMessages(
            ownerFromRequest(request),
            characterTarget(request.body),
            {
                messages,
                chatMetadata: _.isObjectLike(request.body?.chat_metadata) ? request.body.chat_metadata : {},
                integrity: typeof request.body?.integrity === 'string' ? request.body.integrity : '',
                force: Boolean(request.body?.force),
                incomingGenerationId: typeof request.body?.luker_generation_id === 'string' ? request.body.luker_generation_id : '',
                expectedMessageCount: parseExpectedMessageCount(request.body?.expected_message_count),
                expectedTailMessage: parseExpectedTailMessage(request.body),
                syncGate: false,
            },
        );

        acknowledgeGenerationIdsFromValue(request, messages);
        return response.send({ ok: true, ...result });
    } catch (error) {
        return handleChatWriteError(response, error);
    }
});

router.post('/patch', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const operations = extractOperations(request.body);
        if (operations.length === 0) {
            return response.status(400).send({ error: 'No patch operations found. Expected body.operations or body.operation.' });
        }

        const touchesMessageContent = patchOperationsTouchMessageContent(operations);
        const incomingGenerationId = touchesMessageContent && typeof request.body?.luker_generation_id === 'string'
            ? request.body.luker_generation_id
            : '';
        const result = await patchMessages(
            ownerFromRequest(request),
            characterTarget(request.body),
            {
                operations,
                chatMetadata: _.isObjectLike(request.body?.chat_metadata) ? request.body.chat_metadata : {},
                integrity: typeof request.body?.integrity === 'string' ? request.body.integrity : '',
                force: Boolean(request.body?.force),
                incomingGenerationId,
                allowMissing: true,
                allowDocumentPointers: false,
                expectedMessageCount: parseExpectedMessageCount(request.body?.expected_message_count),
                syncGate: false,
            },
        );

        acknowledgeGenerationIdsFromValue(request, operations, { includeBodyGenerationId: touchesMessageContent });
        return response.send({ ok: true, ...result });
    } catch (error) {
        return handleChatWriteError(response, error);
    }
});

router.post('/meta', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!_.isObjectLike(request.body?.chat_metadata) || Array.isArray(request.body?.chat_metadata)) {
            return response.status(400).send({ error: 'Expected body.chat_metadata object.' });
        }
        if (typeof request.body?.file_name !== 'string' || !String(request.body.file_name).trim()) {
            return response.status(400).send({ error: 'Expected body.file_name string.' });
        }

        const result = await updateMetadata(
            ownerFromRequest(request),
            characterTarget(request.body),
            {
                chatMetadata: request.body.chat_metadata,
                integrity: typeof request.body.integrity === 'string' ? request.body.integrity : null,
                force: Boolean(request.body.force),
                syncGate: false,
            },
        );

        return response.send({ ok: true, ...result });
    } catch (error) {
        return handleChatWriteError(response, error);
    }
});

router.post('/meta/patch', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (typeof request.body?.file_name !== 'string' || !String(request.body.file_name).trim()) {
            return response.status(400).send({ error: 'Expected body.file_name string.' });
        }
        const operations = extractOperations(request.body);
        if (operations.length === 0) {
            return response.status(400).send({ error: 'No metadata patch operations found. Expected body.operations or body.operation.' });
        }

        const result = await patchMetadata(
            ownerFromRequest(request),
            characterTarget(request.body),
            {
                operations,
                integrity: extractMetadataPatchIntegrity(request.body),
                force: Boolean(request.body.force),
                syncGate: false,
            },
        );

        return response.send({ ok: true, ...result });
    } catch (error) {
        return handleChatWriteError(response, error, {
            patchConflictMessage: 'Chat metadata patch conflict.',
            patchValidationMessage: 'Invalid metadata patch payload.',
        });
    }
});

router.post('/get', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const dirName = resolveAvatarDirectoryName(request.body?.avatar_url);
        if (!isCharacterPathSafe(request, dirName)) {
            return response.sendStatus(400);
        }

        if (!request.body?.file_name) {
            return response.send([]);
        }

        const chat = await getChat(ownerFromRequest(request), characterTarget(request.body));
        if (!chat) {
            return response.send([]);
        }

        return response.send(withEmbeddedIntegrity(chat));
    } catch (error) {
        return handleChatGetError(response, error);
    }
});

router.get('/state/get', async function (request, response) {
    const target = chatStateTargetFromQuery(request.query);
    let namespace;
    try {
        namespace = normalizeChatStateNamespace(request.query?.namespace);
    } catch (error) {
        if (error instanceof ChatValidationError) {
            const badResource = `chat-state:${target?.is_group ? 'group' : 'chat'}:${target?.is_group ? target?.id : `${target?.avatar_url}:${target?.file_name}`}:`;
            return sendResourceReadError(response, {
                code: 'invalid_args',
                resource: badResource,
                detail: error.message,
                status: 400,
            });
        }
        throw error;
    }
    const resource = `chat-state:${target?.is_group ? 'group' : 'chat'}:${target?.is_group ? target?.id : `${target?.avatar_url}:${target?.file_name}`}:${namespace}`;
    if (!target) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource,
            detail: 'Expected a valid chat state target.',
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
        const data = await getChatState(
            ownerFromRequest(request),
            stateTargetFromBody(target),
            namespace,
        );
        return sendJsonResource(request, response, {
            resource,
            value: { ok: true, data },
        });
    } catch (error) {
        if (error instanceof UnreadableResourceError) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource,
                detail: error.message || 'Chat state document is not valid JSON.',
                status: 422,
            });
        }
        if (error instanceof ChatValidationError) {
            return sendResourceReadError(response, {
                code: 'invalid_args',
                resource,
                detail: error.code === 'invalid_namespace'
                    ? 'Expected a state namespace.'
                    : 'Expected a valid chat state target.',
                status: 400,
            });
        }
        console.error('Error reading chat state sidecar:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource,
            detail: 'Failed to read chat state.',
            status: 500,
        });
    }
});

router.post('/state/get', async function (request, response) {
    try {
        const target = request.body || {};
        const data = await getChatState(
            ownerFromRequest(request),
            stateTargetFromBody(target),
            target?.namespace,
        );
        return response.send({ ok: true, data });
    } catch (error) {
        return handleStateError(response, error, 'Error reading chat state sidecar:');
    }
});

router.post('/state/list', async function (request, response) {
    try {
        const target = request.body || {};
        const namespaces = await listChatStateNamespaces(
            ownerFromRequest(request),
            stateTargetFromBody(target),
        );
        return response.send({ ok: true, namespaces });
    } catch (error) {
        return handleStateError(response, error, 'Error listing chat state sidecars:');
    }
});

router.post('/state/get-batch', async function (request, response) {
    try {
        const target = request.body || {};
        const data = await getChatStateBatch(
            ownerFromRequest(request),
            stateTargetFromBody(target),
            target?.namespaces,
        );
        return response.send({ ok: true, data });
    } catch (error) {
        return handleStateError(response, error, 'Error reading chat state sidecars:');
    }
});

router.post('/state/patch', async function (request, response) {
    try {
        const target = request.body || {};
        const operations = extractOperations(target);
        if (operations.length === 0) {
            return response.status(400).send({ error: 'No state patch operations found. Expected body.operations or body.operation.' });
        }

        const { applied, created } = await patchChatState(
            ownerFromRequest(request),
            stateTargetFromBody(target),
            {
                namespace: target?.namespace,
                operations,
                syncGate: false,
            },
        );
        return response.send({ ok: true, applied, created });
    } catch (error) {
        return handleStateError(response, error, 'Error patching chat state sidecar:');
    }
});

router.post('/state/delete', async function (request, response) {
    try {
        const target = request.body || {};
        const result = await deleteChatState(
            ownerFromRequest(request),
            stateTargetFromBody(target),
            target?.namespace,
            { syncGate: false },
        );
        return response.send({ ok: true, ...result });
    } catch (error) {
        return handleStateError(response, error, 'Error deleting chat state sidecar:');
    }
});

router.post('/rename', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body || !request.body.original_file || !request.body.renamed_file) {
            return response.status(400).send({ error: 'invalid_request' });
        }

        const isGroup = Boolean(request.body.is_group);
        const charDir = isGroup ? '' : resolveAvatarDirectoryName(request.body.avatar_url);
        if (!isGroup && !isCharacterPathSafe(request, charDir)) {
            return response.status(400).send({ error: 'invalid_request' });
        }

        const result = await renameChat(ownerFromRequest(request), {
            isGroup,
            charDir,
            originalName: request.body.original_file,
            renamedName: request.body.renamed_file,
            avatar: request.body.avatar_url || '',
            syncGate: false,
        });

        console.info('Successfully renamed chat file.');
        return response.send({ ok: true, ...result });
    } catch (error) {
        if (error instanceof ChatValidationError) {
            return response.status(error.status).send({ error: error.code });
        }
        if (error instanceof NotFoundError) {
            return response.status(400).send({ error: 'chat_not_found' });
        }
        if (error instanceof ConflictError) {
            return response.status(409).send({ error: chatRenameConflictReason(error.code) });
        }
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error('Error renaming chat file:', error);
        return response.status(500).send({ error: 'write_failed', detail: String(error?.message || error || '') });
    }
});

router.post('/rename-character', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const avatarUrl = typeof request.body?.avatar_url === 'string' ? request.body.avatar_url.trim() : '';
        const newName = typeof request.body?.new_name === 'string' ? request.body.new_name : '';
        if (!avatarUrl || !newName) {
            return response.status(400).send({ error: 'invalid_request' });
        }

        const charDir = resolveAvatarDirectoryName(avatarUrl);
        if (!isCharacterPathSafe(request, charDir)) {
            return response.status(400).send({ error: 'invalid_request' });
        }

        const owner = ownerFromRequest(request);
        const result = await renameCharacterChats(owner, {
            avatarUrl,
            newName,
            previousDisplayName: typeof request.body?.previous_display_name === 'string'
                ? request.body.previous_display_name
                : '',
            renameChatFiles: Boolean(request.body?.rename_chat_files),
            activeChat: typeof request.body?.active_chat === 'string' ? request.body.active_chat : '',
            syncCharacterPointer: true,
            syncGate: false,
        });

        return response.send({ ok: true, ...result });
    } catch (error) {
        if (error instanceof ChatValidationError) {
            return response.status(error.status).send({ error: error.code });
        }
        if (error instanceof ConflictError) {
            return response.status(409).send({ error: error.code, details: error.details });
        }
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error('Error updating past chats for renamed character:', error);
        return response.status(500).send({ error: 'write_failed', detail: String(error?.message || error || '') });
    }
});

router.post('/delete', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body || !request.body.chatfile) {
            return response.sendStatus(400);
        }

        const dirName = resolveAvatarDirectoryName(request.body.avatar_url);
        const safeFileName = sanitize(`${stripJsonlExt(String(request.body.chatfile))}.jsonl`);
        if (!isCharacterPathSafe(request, dirName, safeFileName)) {
            return response.sendStatus(400);
        }

        await deleteChat(
            ownerFromRequest(request),
            { isGroup: false, avatarUrl: request.body.avatar_url, chatfile: request.body.chatfile },
            { syncGate: false },
        );
        return response.send({ ok: true });
    } catch (error) {
        if (error instanceof ChatValidationError) {
            return response.sendStatus(error.status);
        }
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

const chatExportTickets = createDownloadTicketStore();

function parseChatExportRequest(request, response) {
    const rawFile = request.body?.file;
    const isGroup = Boolean(request.body?.is_group);
    if (
        typeof rawFile !== 'string'
        || !rawFile.trim()
        || (!isGroup && (typeof request.body?.avatar_url !== 'string' || !request.body.avatar_url.trim()))
    ) {
        response.sendStatus(400);
        return null;
    }

    const file = rawFile.trim();
    const target = isGroup
        ? { isGroup: true, id: file }
        : { isGroup: false, avatarUrl: request.body.avatar_url, file };
    const format = request.body.format;
    const fallbackExt = format === 'jsonl' ? 'jsonl' : 'txt';
    const fallbackBase = path.basename(stripJsonlExt(file));
    const fallbackName = `${(!fallbackBase || fallbackBase === '.' || fallbackBase === '..') ? 'chat' : fallbackBase}.${fallbackExt}`;
    const rawName = typeof request.body.exportfilename === 'string' ? request.body.exportfilename.trim() : '';
    const candidateName = rawName ? path.basename(rawName) : '';
    const exportfilename = (!candidateName || candidateName === '.' || candidateName === '..')
        ? fallbackName
        : candidateName;

    return {
        isGroup,
        target,
        format,
        exportfilename,
        avatarUrl: request.body.avatar_url,
        file,
    };
}

function buildMissingChatExportError(parsed) {
    const targetLabel = parsed.isGroup ? 'group' : (resolveAvatarDirectoryName(parsed.avatarUrl) || 'character');
    return `Could not find chat to export. Source chat: ${targetLabel}/${stripJsonlExt(parsed.file)}.`;
}

function classifyChatExportError(error) {
    if (error instanceof ChatValidationError) {
        return {
            status: Number.isInteger(error.status) ? error.status : 400,
            error: error.code || error.message || 'invalid_target',
        };
    }
    if (error instanceof InvalidArgumentError) {
        return {
            status: 400,
            error: error.message || 'invalid_argument',
        };
    }
    return {
        status: 500,
        error: String(error?.message || 'Chat export failed.'),
    };
}

router.post('/export', validateAvatarUrlMiddleware, async function (request, response) {
    const parsed = parseChatExportRequest(request, response);
    if (!parsed) {
        return;
    }

    try {
        const exported = await exportChat(ownerFromRequest(request), parsed.target, parsed.format);
        if (exported == null) {
            const errorMessage = buildMissingChatExportError(parsed);
            console.error(errorMessage);
            return response.status(404).json({ error: errorMessage });
        }

        console.info(`Chat exported as ${parsed.exportfilename}`);
        response.setHeader('Content-Type', exported.contentType);
        response.setHeader('Content-Disposition', `attachment; filename="${encodeURI(parsed.exportfilename)}"`);
        return response.status(200).send(exported.content);
    } catch (error) {
        const classified = classifyChatExportError(error);
        console.error('chat export failed.', error);
        return response.status(classified.status).json({ error: classified.error });
    }
});

router.post('/export/ticket', validateAvatarUrlMiddleware, async function (request, response) {
    const parsed = parseChatExportRequest(request, response);
    if (!parsed) {
        return;
    }

    try {
        const summary = await getChatSummary(ownerFromRequest(request), parsed.target);
        if (summary == null) {
            const errorMessage = buildMissingChatExportError(parsed);
            console.error(errorMessage);
            return response.status(404).json({ error: errorMessage });
        }

        const { ticket } = chatExportTickets.create({
            ownerHandle: request.user.profile.handle,
            fileName: parsed.exportfilename,
            payload: parsed,
        });

        response.setHeader('Cache-Control', 'no-store');
        return response.json({
            ticket,
            downloadUrl: `/api/chats/export/download/${ticket}`,
            statusUrl: `/api/chats/export/ticket/${ticket}`,
            cancelUrl: `/api/chats/export/ticket/${ticket}/cancel`,
            fileName: parsed.exportfilename,
        });
    } catch (error) {
        const classified = classifyChatExportError(error);
        console.error('chat export ticket creation failed.', error);
        return response.status(classified.status).json({ error: classified.error });
    }
});

router.get('/export/ticket/:ticket', function (request, response) {
    response.setHeader('Cache-Control', 'no-store');
    const lookup = chatExportTickets.getStatus(request.params.ticket, request.user.profile.handle);
    if (!lookup.ok) {
        return response.status(lookup.status).json({ error: lookup.error });
    }
    return response.json(lookup.status);
});

router.post('/export/ticket/:ticket/cancel', function (request, response) {
    response.setHeader('Cache-Control', 'no-store');
    const result = chatExportTickets.cancel(request.params.ticket, request.user.profile.handle);
    if (!result.ok) {
        return response.status(result.status).json({ error: result.error });
    }
    return response.json(result.status);
});

router.head('/export/download/:ticket', async function (request, response) {
    response.setHeader('Cache-Control', 'no-store');
    const peeked = chatExportTickets.peek(request.params.ticket, request.user.profile.handle);
    if (!peeked.ok) {
        return response.status(peeked.status).end();
    }

    const { entry } = peeked;
    const parsed = entry.payload;
    try {
        const summary = await getChatSummary(ownerFromRequest(request), parsed.target);
        if (summary == null) {
            return response.status(404).end();
        }
        const contentType = parsed.format === 'jsonl'
            ? 'application/x-ndjson; charset=utf-8'
            : 'text/plain; charset=utf-8';
        response.attachment(entry.fileName);
        response.setHeader('Content-Type', contentType);
        response.setHeader('X-Content-Type-Options', 'nosniff');
        return response.status(200).end();
    } catch (error) {
        const classified = classifyChatExportError(error);
        console.error('chat export HEAD probe failed.', error);
        return response.status(classified.status).end();
    }
});

router.get('/export/download/:ticket', async function (request, response) {
    response.setHeader('Cache-Control', 'no-store');
    const claimed = chatExportTickets.claim(request.params.ticket, request.user.profile.handle);
    if (!claimed.ok) {
        return response.status(claimed.status).json({ error: claimed.error });
    }

    const { entry } = claimed;
    if (response.destroyed || response.closed || response.writableEnded) {
        chatExportTickets.markAborted(entry.ticket, 0);
        return;
    }
    const parsed = entry.payload;
    let cancelledByClient = false;
    let detachResponse = () => {};
    const destroyExportResponse = (error) => {
        if (response.destroyed || response.writableEnded) {
            return;
        }
        if (typeof response.listenerCount === 'function' && response.listenerCount('error') === 0) {
            response.once?.('error', () => {});
        }
        response.destroy(error instanceof Error ? error : new Error(String(error)));
    };
    const registered = chatExportTickets.setAbortHandler(entry.ticket, () => {
        cancelledByClient = true;
        detachResponse();
        destroyExportResponse(new Error('Chat export download cancelled by client.'));
    });
    if (!registered || cancelledByClient) {
        return;
    }

    try {
        const exported = await exportChat(ownerFromRequest(request), parsed.target, parsed.format);
        if (cancelledByClient || response.destroyed || response.closed || response.writableEnded) {
            chatExportTickets.markAborted(entry.ticket, 0);
            return;
        }
        if (exported == null) {
            const errorMessage = buildMissingChatExportError(parsed);
            console.error(errorMessage);
            chatExportTickets.markError(entry.ticket, errorMessage);
            return response.status(404).json({ error: errorMessage });
        }

        const payloadBuffer = Buffer.isBuffer(exported.content)
            ? exported.content
            : Buffer.from(String(exported.content), 'utf8');
        let settled = false;

        const detach = () => {
            response.off?.('finish', onFinish);
            response.off?.('close', onClose);
            response.off?.('error', onError);
        };
        detachResponse = detach;
        const onFinish = () => {
            detach();
            if (!settled) {
                settled = true;
                chatExportTickets.markDone(entry.ticket, payloadBuffer.byteLength);
            }
        };
        const onClose = () => {
            detach();
            if (!response.writableFinished && !settled) {
                settled = true;
                chatExportTickets.markAborted(entry.ticket, 0);
            }
        };
        const onError = (err) => {
            detach();
            if (!settled) {
                settled = true;
                chatExportTickets.markError(entry.ticket, err?.message || 'Chat export failed');
            }
        };
        response.once?.('finish', onFinish);
        response.once?.('close', onClose);
        response.once?.('error', onError);

        if (cancelledByClient) {
            detach();
            return;
        }

        console.info(`Chat exported as ${entry.fileName}`);
        response.attachment(entry.fileName);
        response.setHeader('Content-Type', exported.contentType);
        response.setHeader('X-Content-Type-Options', 'nosniff');
        chatExportTickets.updateProgress(entry.ticket, payloadBuffer.byteLength);
        return response.status(200).send(payloadBuffer);
    } catch (error) {
        if (cancelledByClient) {
            chatExportTickets.markAborted(entry.ticket, 0);
            return;
        }
        const classified = classifyChatExportError(error);
        console.error('chat export download failed.', error);
        chatExportTickets.markError(entry.ticket, classified.error);
        if (!response.headersSent) {
            response.removeHeader?.('Content-Disposition');
            response.removeHeader?.('Content-Type');
            return response.status(classified.status).json({ error: classified.error });
        }
        destroyExportResponse(error);
    }
});

router.post('/group/import', uploadAvatarMiddleware, async function (request, response) {
    try {
        const filedata = request.file;
        if (!filedata) {
            return response.sendStatus(400);
        }

        const data = readUploadedTempFile(filedata);
        const groupId = request.body?.group_id ?? request.body?.groupId ?? null;
        const { chatName, group } = await importGroupChat(ownerFromRequest(request), {
            rawData: data,
            groupId,
            syncGate: false,
        });
        return response.send(group ? { res: chatName, group } : { res: chatName });
    } catch (error) {
        if (error instanceof ChatValidationError) {
            return response.status(error.status).send({ error: error.code });
        }
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error(error);
        return response.status(500).send({ error: true });
    }
});

router.post('/import', uploadAvatarMiddleware, validateAvatarUrlMiddleware, async function (request, response) {
    if (!request.body || !request.file || !request.body.avatar_url) {
        return response.sendStatus(400);
    }

    const charDir = resolveAvatarDirectoryName(request.body.avatar_url);
    if (!isCharacterPathSafe(request, charDir)) {
        return response.sendStatus(400);
    }

    try {
        const data = readUploadedTempFile(request.file);
        const { fileNames } = await importCharacterChats(ownerFromRequest(request), {
            charDir,
            avatarUrl: request.body.avatar_url,
            characterName: request.body.character_name,
            userName: request.body.user_name,
            format: request.body.file_type,
            rawData: data,
            syncGate: false,
        });
        return response.send({ res: true, fileNames });
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        if (error instanceof ChatValidationError) {
            return response.status(error.status).send({ error: error.code });
        }
        console.error(error);
        return response.status(500).send({ error: true });
    }
});

router.post('/group/get', async (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        const chat = await getChat(ownerFromRequest(request), groupTarget(request.body));
        if (chat == null) {
            return response.send([]);
        }
        return response.send(withEmbeddedIntegrity(chat));
    } catch (error) {
        return handleChatGetError(response, error);
    }
});

router.post('/group/info', async (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        const info = await getChatSummary(ownerFromRequest(request), groupTarget(request.body));
        if (info == null) {
            return response.send({});
        }
        return response.send(info);
    } catch (error) {
        if (error instanceof ChatValidationError) {
            return response.sendStatus(error.status);
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/group/delete', async (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        await deleteChat(ownerFromRequest(request), groupTarget(request.body), { syncGate: false });
        return response.send({ ok: true });
    } catch (error) {
        if (error instanceof ChatValidationError) {
            return response.sendStatus(error.status);
        }
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/group/save', async function (request, response) {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        const chatData = request.body.chat;
        if (!Array.isArray(chatData)) {
            return response.status(400).send({ error: 'The request\'s body.chat is not an array.' });
        }

        const registerGroupId = request.body.register_group_id ?? request.body.registerGroupId;
        if (registerGroupId !== undefined && registerGroupId !== null && registerGroupId !== '') {
            const { integrity, group } = await saveGroupChatAndRegister(
                ownerFromRequest(request),
                {
                    id: request.body.id,
                    chatData,
                    registerGroupId,
                    force: Boolean(request.body.force),
                    isNewChat: Boolean(request.body.new_chat),
                    checkIntegrity: isChatIntegrityCheckEnabled(),
                    allowHeaderless: true,
                    syncGate: false,
                },
            );

            acknowledgeGenerationIdsFromValue(request, chatData);
            return response.send({ ok: true, integrity, group });
        }

        const { integrity } = await saveChat(
            ownerFromRequest(request),
            groupTarget(request.body),
            {
                chatData,
                force: Boolean(request.body.force),
                isNewChat: Boolean(request.body.new_chat),
                checkIntegrity: isChatIntegrityCheckEnabled(),
                allowHeaderless: true,
                incomingGenerationId: typeof request.body?.luker_generation_id === 'string' ? request.body.luker_generation_id : '',
                syncGate: false,
            },
        );

        acknowledgeGenerationIdsFromValue(request, chatData);
        return response.send({ ok: true, integrity });
    } catch (error) {
        return handleChatWriteError(response, error);
    }
});

router.post('/group/merge', async (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }
        const { id, segments, target_name: desiredName } = request.body;
        if (!Array.isArray(segments) || !desiredName) {
            return response.sendStatus(400);
        }

        const result = await mergeChats(ownerFromRequest(request), {
            isGroup: true,
            parentGroupId: String(id),
            segments,
            targetName: desiredName,
            syncGate: false,
        });
        return response.send({ ok: true, new_chat: result });
    } catch (error) {
        return handleMergeSplitError(response, error, 'POST /group/merge');
    }
});

router.post('/group/split', async (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }
        const { id, source_file_name: sourceFileName, split_points: splitPoints, target_names: targetNames } = request.body;
        if (!sourceFileName || !Array.isArray(splitPoints)) {
            return response.sendStatus(400);
        }

        const { new_chats } = await splitChat(ownerFromRequest(request), {
            isGroup: true,
            parentGroupId: String(id),
            sourceName: sourceFileName,
            splitPoints,
            targetNames,
            syncGate: false,
        });
        return response.send({ ok: true, new_chats });
    } catch (error) {
        return handleMergeSplitError(response, error, 'POST /group/split');
    }
});

router.post('/group/append', async function (request, response) {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        const messages = extractMessages(request.body);
        if (messages.length === 0) {
            return response.status(400).send({ error: 'No message payload found. Expected body.messages or body.message.' });
        }

        const result = await appendMessages(
            ownerFromRequest(request),
            groupTarget(request.body),
            {
                messages,
                chatMetadata: _.isObjectLike(request.body.chat_metadata) ? request.body.chat_metadata : {},
                integrity: typeof request.body.integrity === 'string' ? request.body.integrity : '',
                force: Boolean(request.body.force),
                incomingGenerationId: typeof request.body.luker_generation_id === 'string' ? request.body.luker_generation_id : '',
                expectedMessageCount: parseExpectedMessageCount(request.body.expected_message_count),
                expectedTailMessage: parseExpectedTailMessage(request.body),
                syncGate: false,
            },
        );

        acknowledgeGenerationIdsFromValue(request, messages);
        return response.send({ ok: true, ...result });
    } catch (error) {
        return handleChatWriteError(response, error);
    }
});

router.post('/group/patch', async function (request, response) {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        const operations = extractOperations(request.body);
        if (operations.length === 0) {
            return response.status(400).send({ error: 'No patch operations found. Expected body.operations or body.operation.' });
        }

        const touchesMessageContent = patchOperationsTouchMessageContent(operations);
        const incomingGenerationId = touchesMessageContent && typeof request.body.luker_generation_id === 'string'
            ? request.body.luker_generation_id
            : '';
        const result = await patchMessages(
            ownerFromRequest(request),
            groupTarget(request.body),
            {
                operations,
                chatMetadata: _.isObjectLike(request.body.chat_metadata) ? request.body.chat_metadata : {},
                integrity: typeof request.body.integrity === 'string' ? request.body.integrity : '',
                force: Boolean(request.body.force),
                incomingGenerationId,
                allowMissing: false,
                allowDocumentPointers: true,
                expectedMessageCount: parseExpectedMessageCount(request.body.expected_message_count),
                syncGate: false,
            },
        );

        acknowledgeGenerationIdsFromValue(request, operations, { includeBodyGenerationId: touchesMessageContent });
        return response.send({ ok: true, ...result });
    } catch (error) {
        return handleChatWriteError(response, error, { notFoundMessage: 'Chat not found.' });
    }
});

router.post('/group/meta', async function (request, response) {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }
        if (!_.isObjectLike(request.body?.chat_metadata) || Array.isArray(request.body?.chat_metadata)) {
            return response.status(400).send({ error: 'Expected body.chat_metadata object.' });
        }

        const result = await updateMetadata(
            ownerFromRequest(request),
            groupTarget(request.body),
            {
                chatMetadata: request.body.chat_metadata,
                integrity: typeof request.body.integrity === 'string' ? request.body.integrity : null,
                force: Boolean(request.body.force),
                syncGate: false,
            },
        );

        return response.send({ ok: true, ...result });
    } catch (error) {
        return handleChatWriteError(response, error);
    }
});

router.post('/group/meta/patch', async function (request, response) {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }
        const operations = extractOperations(request.body);
        if (operations.length === 0) {
            return response.status(400).send({ error: 'No metadata patch operations found. Expected body.operations or body.operation.' });
        }

        const result = await patchMetadata(
            ownerFromRequest(request),
            groupTarget(request.body),
            {
                operations,
                integrity: extractMetadataPatchIntegrity(request.body),
                force: Boolean(request.body.force),
                syncGate: false,
            },
        );

        return response.send({ ok: true, ...result });
    } catch (error) {
        return handleChatWriteError(response, error, {
            patchConflictMessage: 'Chat metadata patch conflict.',
            patchValidationMessage: 'Invalid metadata patch payload.',
        });
    }
});

router.post('/search', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const { query, avatar_url, group_id, all, max } = request.body || {};
        const searchAll = Boolean(all);
        const results = await searchChats(ownerFromRequest(request), {
            query,
            all: searchAll,
            max,
            groupId: searchAll ? undefined : group_id,
            charDir: (searchAll || group_id) ? '' : resolveAvatarDirectoryName(avatar_url),
        });
        return response.send(results);
    } catch (error) {
        if (error instanceof ChatValidationError) {
            return response.status(error.status).json({ error: error.code });
        }
        console.error('Chat search error:', error);
        return response.status(500).json({ error: 'Search failed' });
    }
});

router.post('/recent', async function (request, response) {
    try {
        const results = await getRecentChats(ownerFromRequest(request), {
            pinned: request.body?.pinned,
            max: request.body?.max,
        });
        return response.send(results);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/delete-atomic', async function (request, response) {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).send({ error: 'Request body must be a JSON object.' });
    }
    const common = parseDeleteAtomicCommonFields(body);
    if (common.error) {
        return response.status(400).send({ error: common.error });
    }
    const avatarUrl = body.avatarUrl ?? body.avatar_url ?? '';
    const charDir = body.charDir ?? body.char_dir ?? '';
    const chatFile = body.chatFile ?? body.chat_file ?? body.fileName ?? body.file_name ?? body.chatfile;
    if ((!avatarUrl && !charDir) || typeof chatFile !== 'string' || !chatFile.trim()) {
        return response.status(400).send({ error: 'avatarUrl (or charDir) and chatFile are required.' });
    }

    try {
        const result = await deleteChatAtomic(ownerFromRequest(request), {
            isGroup: false,
            avatarUrl: typeof avatarUrl === 'string' ? avatarUrl : '',
            charDir: typeof charDir === 'string' ? charDir : '',
            chatFile,
            mediaPaths: common.mediaPaths,
            deleteLorebook: common.deleteLorebook,
            deleteLorebooks: common.deleteLorebooks,
            selectFallbackChat: common.selectFallbackChat,
            undoable: common.undoable,
            syncGate: false,
        });
        return response.send(result);
    } catch (error) {
        return handleAtomicLifecycleError(response, error, 'POST /api/chats/delete-atomic failed:');
    }
});

router.post('/group/delete-atomic', async function (request, response) {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).send({ error: 'Request body must be a JSON object.' });
    }
    const common = parseDeleteAtomicCommonFields(body);
    if (common.error) {
        return response.status(400).send({ error: common.error });
    }
    const groupId = body.groupId ?? body.group_id;
    const chatFile = body.chatFile ?? body.chat_file ?? body.chatId ?? body.chat_id ?? body.id ?? body.fileName ?? body.file_name;
    if (typeof groupId !== 'string' || !groupId.trim() || typeof chatFile !== 'string' || !chatFile.trim()) {
        return response.status(400).send({ error: 'groupId and chatFile are required.' });
    }

    try {
        const result = await deleteChatAtomic(ownerFromRequest(request), {
            isGroup: true,
            groupId,
            chatFile,
            mediaPaths: common.mediaPaths,
            deleteLorebook: common.deleteLorebook,
            deleteLorebooks: common.deleteLorebooks,
            selectFallbackChat: common.selectFallbackChat,
            undoable: common.undoable,
            syncGate: false,
        });
        return response.send(result);
    } catch (error) {
        return handleAtomicLifecycleError(response, error, 'POST /api/chats/group/delete-atomic failed:');
    }
});

router.post('/rename-atomic', async function (request, response) {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).send({ error: 'Request body must be a JSON object.' });
    }
    const isGroup = body.isGroup ?? body.is_group ?? false;
    if (typeof isGroup !== 'boolean') {
        return response.status(400).send({ error: 'isGroup must be a boolean.' });
    }
    const avatarUrl = body.avatarUrl ?? body.avatar_url ?? '';
    const charDir = body.charDir ?? body.char_dir ?? '';
    const groupId = body.groupId ?? body.group_id ?? '';
    const oldFileName = body.oldFileName ?? body.old_file_name ?? body.original_file;
    const newFileName = body.newFileName ?? body.new_file_name ?? body.renamed_file;

    if (typeof oldFileName !== 'string' || !oldFileName.trim() || typeof newFileName !== 'string' || !newFileName.trim()) {
        return response.status(400).send({ error: 'oldFileName and newFileName are required.' });
    }
    if (isGroup && (typeof groupId !== 'string' || !groupId.trim())) {
        return response.status(400).send({ error: 'groupId is required for group chat rename.' });
    }
    if (!isGroup && !avatarUrl && !charDir) {
        return response.status(400).send({ error: 'avatarUrl (or charDir) is required for character chat rename.' });
    }

    try {
        const result = await renameChatAtomic(ownerFromRequest(request), {
            isGroup,
            avatarUrl: typeof avatarUrl === 'string' ? avatarUrl : '',
            charDir: typeof charDir === 'string' ? charDir : '',
            groupId: typeof groupId === 'string' ? groupId : '',
            oldFileName,
            newFileName,
            syncGate: false,
        });
        return response.send(result);
    } catch (error) {
        return handleAtomicLifecycleError(response, error, 'POST /api/chats/rename-atomic failed:');
    }
});

router.post('/group/list', async function (request, response) {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).send({ error: 'Request body must be a JSON object.' });
    }
    const groupId = body.groupId ?? body.group_id ?? body.id;
    if (typeof groupId !== 'string' || !groupId.trim()) {
        return response.status(400).send({ error: 'groupId is required.' });
    }

    try {
        const chats = await listGroupChats(ownerFromRequest(request), { groupId });
        return response.send(chats);
    } catch (error) {
        return handleAtomicLifecycleError(response, error, 'POST /api/chats/group/list failed:');
    }
});

router.post('/branch', async function (request, response) {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).send({ error: 'Request body must be a JSON object.' });
    }

    const isGroup = body.isGroup ?? body.is_group ?? false;
    if (typeof isGroup !== 'boolean') {
        return response.status(400).send({ error: 'isGroup must be a boolean.' });
    }

    const avatarUrl = body.avatarUrl ?? body.avatar_url ?? '';
    const charDir = body.charDir ?? body.char_dir ?? '';
    const groupId = body.groupId ?? body.group_id ?? '';
    const sourceChatFile = body.sourceChatFile ?? body.source_chat_file ?? body.chatFile ?? body.chat_file ?? body.fileName ?? body.file_name;
    const mesId = body.mesId ?? body.mes_id;
    const swipeId = body.swipeId ?? body.swipe_id ?? null;
    const targetChatFile = body.targetChatFile ?? body.target_chat_file ?? body.targetName ?? body.target_name;
    const mode = body.mode ?? 'branch';
    const bookmarkName = body.bookmarkName ?? body.bookmark_name ?? '';
    const copySidecars = body.copySidecars ?? body.copy_sidecars;

    if (typeof sourceChatFile !== 'string' || !sourceChatFile.trim()) {
        return response.status(400).send({ error: 'sourceChatFile is required.' });
    }
    if (isGroup && (typeof groupId !== 'string' || !groupId.trim())) {
        return response.status(400).send({ error: 'groupId is required for group chat branch.' });
    }
    if (!isGroup && !avatarUrl && !charDir) {
        return response.status(400).send({ error: 'avatarUrl (or charDir) is required for character chat branch.' });
    }

    try {
        const result = await branchChatAtomic(ownerFromRequest(request), {
            isGroup,
            avatarUrl: typeof avatarUrl === 'string' ? avatarUrl : '',
            charDir: typeof charDir === 'string' ? charDir : '',
            groupId: typeof groupId === 'string' ? groupId : '',
            sourceChatFile,
            mesId,
            swipeId,
            targetChatFile,
            mode,
            bookmarkName,
            copySidecars,
            syncGate: false,
        });
        return response.send(result);
    } catch (error) {
        return handleAtomicLifecycleError(response, error, 'POST /api/chats/branch failed:');
    }
});

router.post('/convert-to-group', async function (request, response) {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).send({ error: 'Request body must be a JSON object.' });
    }

    const avatarUrl = body.avatarUrl ?? body.avatar_url;
    const chatFile = body.chatFile ?? body.chat_file ?? body.fileName ?? body.file_name;
    const groupName = body.groupName ?? body.group_name;
    const members = body.members;

    if (typeof avatarUrl !== 'string' || !avatarUrl.trim() || typeof chatFile !== 'string' || !chatFile.trim()) {
        return response.status(400).send({ error: 'avatarUrl and chatFile are required.' });
    }

    try {
        const result = await convertSoloChatToGroup(ownerFromRequest(request), {
            avatarUrl,
            chatFile,
            groupName,
            members,
            syncGate: false,
        });
        return response.send(result);
    } catch (error) {
        return handleAtomicLifecycleError(response, error, 'POST /api/chats/convert-to-group failed:');
    }
});
