import fs from 'node:fs';

import _ from 'lodash';

import { applyPatch as applyJsonPatch } from '../../public/scripts/util/fast-json-patch.js';
import { NotFoundError, UnreadableResourceError } from '../storage/errors.js';
import { getChatRepo } from '../storage/index.js';
import { assertSafeRepoName } from '../storage/name-validation.js';
import { tryReadFileSync } from '../util.js';
import {
    CHAT_PRE_OVERWRITE_BACKUP_PREFIX,
    backupChatSync,
    isChatIntegrityCheckEnabled,
    snapshotChatBeforeOverwrite,
} from './backups.js';
import {
    afterChatWrite,
    getGenerationIdCacheKey,
    normalizeOperations,
    readLastChatGenerationId,
    resolveChatTarget,
    throwIfIntegrityConflict,
    withOptionalSyncGate,
    writeLastChatGenerationId,
} from './common.js';
import {
    ChatIntegrityConflictError,
    ChatPatchValidationError,
    ChatValidationError,
    classifyChatPatchError,
} from './errors.js';
import {
    createChatHeader,
    isChatMessageLike,
    sanitizeOperationsAgainstLukerGenerationId,
    stripLukerGenerationIdFromMessage,
} from './transforms.js';

const metadataIntegrityRotationListeners = new Set();

/**
 * Registers a listener invoked whenever a metadata-only chat write (`updateMetadata`
 * or `patchMetadata`) rotates an existing chat's integrity without changing its body.
 */
export function registerMetadataIntegrityRotationListener(listener) {
    if (typeof listener !== 'function') {
        return () => {};
    }
    metadataIntegrityRotationListeners.add(listener);
    return () => {
        metadataIntegrityRotationListeners.delete(listener);
    };
}

function notifyMetadataIntegrityRotation(resolved, previousIntegrity, nextIntegrity) {
    const prev = typeof previousIntegrity === 'string' ? previousIntegrity.trim() : '';
    const next = typeof nextIntegrity === 'string' ? nextIntegrity.trim() : '';
    if (!prev || !next || prev === next || metadataIntegrityRotationListeners.size === 0) {
        return;
    }
    const event = {
        handle: resolved.handle,
        isGroup: resolved.isGroup,
        charDir: resolved.charDir,
        name: resolved.name,
        groupId: resolved.groupId,
        previousIntegrity: prev,
        nextIntegrity: next,
    };
    for (const listener of [...metadataIntegrityRotationListeners]) {
        try {
            listener(event);
        } catch (error) {
            console.error('[chats/mutations] metadata integrity rotation listener failed:', error);
        }
    }
}

/**
 * Saves a full chat payload with integrity checking, backup scheduling, and index refresh.
 */
export async function saveChat(
    owner,
    target,
    { chatData, force = false, isNewChat = false, checkIntegrity = true, allowHeaderless = false, incomingGenerationId = '', syncGate = true } = {},
) {
    const resolved = resolveChatTarget(owner, target);
    assertSafeRepoName(resolved.name, { field: resolved.isGroup ? 'id' : 'file_name', extension: '.jsonl' });

    if (!Array.isArray(chatData)) {
        throw new ChatValidationError('chat_not_array', 400);
    }
    if (!allowHeaderless && chatData.length === 0) {
        throw new ChatValidationError('empty_chat_payload', 400);
    }

    let header;
    let body;
    if (allowHeaderless) {
        const looksLikeHeader = chatData.length > 0 && _.isObjectLike(chatData[0]) && !Array.isArray(chatData[0]) && (
            Object.hasOwn(chatData[0], 'chat_metadata')
            || Object.hasOwn(chatData[0], 'user_name')
            || Object.hasOwn(chatData[0], 'character_name')
        );
        header = looksLikeHeader ? chatData[0] : createChatHeader({});
        body = looksLikeHeader ? chatData.slice(1) : chatData;
    } else {
        header = (_.isObjectLike(chatData[0]) && !Array.isArray(chatData[0]))
            ? chatData[0]
            : createChatHeader({});
        body = chatData.slice(1);
    }

    const doIntegrityCheck = Boolean(checkIntegrity) && isChatIntegrityCheckEnabled() && !force;
    const slugFromHeader = doIntegrityCheck
        ? String(header?.chat_metadata?.integrity ?? '').trim()
        : '';
    const expectedIntegrity = slugFromHeader || null;
    const fallbackGenId = body.length > 0 ? String(body[body.length - 1]?.extra?.luker_generation_id || '').trim() : '';
    const incomingId = (typeof incomingGenerationId === 'string' ? incomingGenerationId.trim() : '') || fallbackGenId;
    const genIdKey = getGenerationIdCacheKey(resolved);

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();

        // A chat the client just started must not replace a chat that already has messages.
        if (doIntegrityCheck && isNewChat) {
            let existing = null;
            try {
                existing = await repo.getHeader(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
            } catch (err) {
                if (err instanceof UnreadableResourceError) {
                    throw new ChatIntegrityConflictError({
                        currentIntegrity: '',
                        expectedIntegrity: slugFromHeader,
                    });
                }
                throw err;
            }
            if (existing && existing.messageCount > 0) {
                throw new ChatIntegrityConflictError({
                    currentIntegrity: typeof existing.integrity === 'string' ? existing.integrity : '',
                    expectedIntegrity: slugFromHeader,
                });
            }
        }

        // When integrity checking is active, an incoming save without a slug must not
        // overwrite an existing chat that already carries an integrity slug (or is unreadable).
        if (doIntegrityCheck && expectedIntegrity === null && !isNewChat) {
            let existing = null;
            try {
                existing = await repo.getHeader(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
            } catch (err) {
                if (err instanceof UnreadableResourceError) {
                    throw new ChatIntegrityConflictError({
                        currentIntegrity: '',
                        expectedIntegrity: '',
                    });
                }
                throw err;
            }
            const existingIntegrity = typeof existing?.integrity === 'string' ? existing.integrity.trim() : '';
            if (existingIntegrity) {
                throw new ChatIntegrityConflictError({
                    currentIntegrity: existingIntegrity,
                    expectedIntegrity: '',
                });
            }
        }

        // Before a confirmed forced overwrite replaces an existing chat, synchronously
        // snapshot its previous content so the user can restore the pre-overwrite state.
        if (force && owner?.directories?.backups && resolved.backupName) {
            let previousChat = null;
            let unreadableExisting = false;
            try {
                previousChat = await repo.get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
            } catch (err) {
                if (err instanceof UnreadableResourceError) {
                    unreadableExisting = true;
                } else {
                    throw err;
                }
            }
            if (previousChat) {
                snapshotChatBeforeOverwrite({
                    backupName: resolved.backupName,
                    backupDirectory: owner.directories.backups,
                    header: previousChat.header,
                    body: previousChat.body,
                    integrity: previousChat.integrity,
                    contextLabel: resolved.isGroup ? 'group/save' : 'save',
                });
            } else if (unreadableExisting && resolved.logicalFilePath && fs.existsSync(resolved.logicalFilePath)) {
                const previousBytes = tryReadFileSync(resolved.logicalFilePath);
                if (previousBytes) {
                    backupChatSync(
                        owner.directories.backups,
                        resolved.backupName,
                        previousBytes,
                        CHAT_PRE_OVERWRITE_BACKUP_PREFIX,
                    );
                }
            }
        }

        let integrity;
        try {
            ({ integrity } = await repo.save(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                header,
                body,
                expectedIntegrity,
                resolved.repoOptions,
            ));
        } catch (err) {
            if (err instanceof NotFoundError && expectedIntegrity !== null) {
                ({ integrity } = await repo.save(
                    resolved.handle,
                    resolved.charDir,
                    resolved.name,
                    header,
                    body,
                    null,
                    resolved.repoOptions,
                ));
            } else if (err instanceof UnreadableResourceError && expectedIntegrity !== null) {
                throw new ChatIntegrityConflictError({
                    currentIntegrity: '',
                    expectedIntegrity,
                });
            } else {
                throwIfIntegrityConflict(err, expectedIntegrity ?? '');
            }
        }

        if (incomingId) {
            writeLastChatGenerationId(genIdKey, incomingId);
        }

        await afterChatWrite(owner, resolved, {
            header,
            body,
            integrity,
            contextLabel: resolved.isGroup ? 'group/save' : 'save',
        });

        return { integrity };
    });
}

/**
 * Appends messages (or creates a new chat) with tail-message and generation-id deduplication.
 * Executes incrementally through `ChatRepo.appendWithDedup` without reading historical messages on SQL engines.
 */
export async function appendMessages(
    owner,
    target,
    { messages, chatMetadata = {}, integrity = '', force = false, incomingGenerationId = '', syncGate = true } = {},
) {
    const resolved = resolveChatTarget(owner, target);
    if (!Array.isArray(messages) || messages.length === 0) {
        throw new ChatValidationError('messages_required', 400);
    }

    const cleanedMessages = messages.map(m => stripLukerGenerationIdFromMessage(_.cloneDeep(m)));
    const slugRaw = typeof integrity === 'string' ? integrity.trim() : '';
    const incomingId = typeof incomingGenerationId === 'string' ? incomingGenerationId.trim() : '';
    const genIdKey = getGenerationIdCacheKey(resolved);

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        const lastGenerationId = readLastChatGenerationId(genIdKey);
        const matchesCached = Boolean(incomingId && lastGenerationId && incomingId === lastGenerationId);

        let result;
        try {
            result = await repo.appendWithDedup(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                {
                    messages: cleanedMessages,
                    createHeader: () => {
                        const safeMeta = _.isObjectLike(chatMetadata) && !Array.isArray(chatMetadata) ? chatMetadata : {};
                        return createChatHeader(safeMeta);
                    },
                    expectedIntegrity: slugRaw || null,
                    force,
                    incomingGenerationId: incomingId,
                    matchesCachedGenerationId: matchesCached,
                    isEqualTailMessage: (lastStored, candidate) => {
                        if (!isChatMessageLike(lastStored) || !isChatMessageLike(candidate)) return false;
                        const stripped = stripLukerGenerationIdFromMessage(_.cloneDeep(lastStored));
                        return _.isEqual(stripped, candidate);
                    },
                    ...resolved.repoOptions,
                },
            );
        } catch (err) {
            throwIfIntegrityConflict(err, slugRaw);
        }

        if (result.appended === 0) {
            await afterChatWrite(owner, resolved, { skipBackup: true });
            return {
                appended: 0,
                created: false,
                skipped: result.skipped,
                matched_existing_generation_id: result.matchedExistingGenerationId,
                integrity: result.integrity,
            };
        }

        if (incomingId) {
            writeLastChatGenerationId(genIdKey, incomingId);
        }
        await afterChatWrite(owner, resolved, {
            integrity: result.integrity,
            contextLabel: resolved.isGroup ? 'group/append' : 'append',
        });

        if (result.created) {
            return {
                appended: result.appended,
                created: true,
                integrity: result.integrity,
            };
        }
        return {
            appended: result.appended,
            created: false,
            skipped: result.skipped,
            matched_existing_generation_id: false,
            integrity: result.integrity,
        };
    });
}

function prefixMessageRelativeOps(ops) {
    return ops.map((op) => {
        if (!op || typeof op !== 'object' || typeof op.path !== 'string') return op;
        if (op.path === '') return { ...op, path: '/body' };
        return { ...op, path: `/body${op.path}` };
    });
}

/**
 * Applies RFC6902 patch operations to chat messages (and optionally header/body document pointers).
 * Delegates incrementally to `ChatRepo.patch` so SQL engines read and write only affected rows.
 */
export async function patchMessages(
    owner,
    target,
    {
        operations,
        chatMetadata = {},
        integrity = '',
        force = false,
        incomingGenerationId = '',
        allowMissing = true,
        allowDocumentPointers = false,
        syncGate = true,
    } = {},
) {
    const resolved = resolveChatTarget(owner, target);
    const normalizedOperations = normalizeOperations(operations);
    if (normalizedOperations.length === 0) {
        throw new ChatValidationError('operations_required', 400);
    }

    const slugRaw = typeof integrity === 'string' ? integrity.trim() : '';
    const incomingId = typeof incomingGenerationId === 'string' ? incomingGenerationId.trim() : '';
    const genIdKey = getGenerationIdCacheKey(resolved);

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        const sanitizedOperations = sanitizeOperationsAgainstLukerGenerationId(normalizedOperations);

        if (sanitizedOperations.length === 0) {
            const existing = await repo.getHeader(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
            if (!existing && !allowMissing) {
                throw new ChatValidationError('chat_not_found', 400);
            }
            if (existing && slugRaw && !force) {
                const actual = typeof existing.integrity === 'string' ? existing.integrity : '';
                if (!actual || actual !== slugRaw) {
                    throw new ChatIntegrityConflictError({ currentIntegrity: actual, expectedIntegrity: slugRaw });
                }
            }
            if (incomingId) {
                writeLastChatGenerationId(genIdKey, incomingId);
            }
            await afterChatWrite(owner, resolved, { skipBackup: true });
            return {
                applied: 0,
                total_messages: existing?.messageCount ?? 0,
                integrity: existing?.integrity ?? '',
            };
        }

        const isMessageRelativePatch = !allowDocumentPointers || sanitizedOperations.every(operation =>
            typeof operation?.path === 'string'
            && (operation.path === '' || /^\/(?:0|[1-9]\d*|-)(?:\/|$)/.test(operation.path)));

        const documentOps = isMessageRelativePatch
            ? prefixMessageRelativeOps(sanitizedOperations)
            : sanitizedOperations;

        const mergeChatMetadataIntoHeader = (existingHeader) => {
            const mergedHeader = (_.isObjectLike(existingHeader) && !Array.isArray(existingHeader))
                ? _.cloneDeep(existingHeader)
                : createChatHeader({});
            if (_.isObjectLike(chatMetadata) && !Array.isArray(chatMetadata) && Object.keys(chatMetadata).length > 0) {
                mergedHeader.chat_metadata = {
                    ...(_.isObjectLike(mergedHeader.chat_metadata) && !Array.isArray(mergedHeader.chat_metadata)
                        ? mergedHeader.chat_metadata
                        : {}),
                    ...chatMetadata,
                };
            } else if (!_.isObjectLike(mergedHeader.chat_metadata) || Array.isArray(mergedHeader.chat_metadata)) {
                mergedHeader.chat_metadata = {};
            }
            return mergedHeader;
        };

        const expectedForPatch = (!force && slugRaw) ? slugRaw : null;
        let saved;
        try {
            saved = await repo.patch(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                documentOps,
                expectedForPatch,
                {
                    ...resolved.repoOptions,
                    applyPatchFn: (doc, ops, { mutate = true } = {}) => {
                        const result = applyJsonPatch(doc, ops, true, mutate);
                        return result.newDocument;
                    },
                    headerSeed: mergeChatMetadataIntoHeader,
                    createHeaderIfMissing: allowMissing ? () => mergeChatMetadataIntoHeader(null) : null,
                    validateResult: (patchedDoc) => {
                        if (!_.isObjectLike(patchedDoc) || Array.isArray(patchedDoc)) {
                            throw new ChatPatchValidationError('Document patch must produce an object root.');
                        }
                        if (!_.isObjectLike(patchedDoc.header) || Array.isArray(patchedDoc.header)) {
                            throw new ChatPatchValidationError('Document patch must retain an object header.');
                        }
                        if (!Array.isArray(patchedDoc.body)) {
                            throw new ChatPatchValidationError('Message patch must produce an array root.');
                        }
                    },
                },
            );
        } catch (err) {
            if (err instanceof NotFoundError) {
                throw new ChatValidationError('chat_not_found', 400);
            }
            const classified = classifyChatPatchError(err);
            if (classified) {
                throw classified;
            }
            throwIfIntegrityConflict(err, slugRaw);
        }

        if (incomingId) {
            writeLastChatGenerationId(genIdKey, incomingId);
        }
        await afterChatWrite(owner, resolved, {
            integrity: saved.integrity,
            contextLabel: resolved.isGroup ? 'group/patch' : 'patch',
        });

        return {
            applied: sanitizedOperations.length,
            total_messages: saved.totalMessages,
            integrity: saved.integrity,
        };
    });
}

/**
 * Shallow-merges `chatMetadata` into a chat header (creating a header-only chat if absent)
 * without loading or rewriting `chat_messages` on SQL engines.
 */
export async function updateMetadata(
    owner,
    target,
    { chatMetadata, integrity = null, force = false, syncGate = true } = {},
) {
    if (!_.isObjectLike(chatMetadata) || Array.isArray(chatMetadata)) {
        throw new ChatValidationError('invalid_chat_metadata', 400);
    }

    const resolved = resolveChatTarget(owner, target);
    const slugRaw = typeof integrity === 'string' ? integrity.trim() : '';

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        const expected = (!force && slugRaw) ? slugRaw : null;

        let result;
        try {
            result = await repo.patchChatMetadata(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                {
                    transformMetadata: (currentMetadata) => ({
                        ...currentMetadata,
                        ...chatMetadata,
                    }),
                    createHeader: (nextMeta) => createChatHeader(nextMeta),
                    expectedIntegrity: expected,
                    force,
                    ...resolved.repoOptions,
                },
            );
        } catch (err) {
            throwIfIntegrityConflict(err, expected ?? '');
        }

        if (!result.created) {
            notifyMetadataIntegrityRotation(resolved, result.previousIntegrity, result.integrity);
        }

        await afterChatWrite(owner, resolved, {
            integrity: result.integrity,
            contextLabel: resolved.isGroup ? 'group/meta' : 'meta',
        });

        return {
            updated: true,
            total_messages: result.totalMessages,
            created: result.created,
            integrity: result.integrity,
        };
    });
}

/**
 * Applies RFC6902 patch operations to `chat_metadata` (creating a header-only chat if absent)
 * without loading or rewriting `chat_messages` on SQL engines.
 */
export async function patchMetadata(
    owner,
    target,
    { operations, integrity = null, force = false, syncGate = true } = {},
) {
    const normalizedOperations = normalizeOperations(operations);
    if (normalizedOperations.length === 0) {
        throw new ChatValidationError('operations_required', 400);
    }

    const resolved = resolveChatTarget(owner, target);
    const slugRaw = typeof integrity === 'string' ? integrity.trim() : '';

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        const expected = (!force && slugRaw) ? slugRaw : null;

        let result;
        try {
            result = await repo.patchChatMetadata(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                {
                    transformMetadata: (currentMetadata) => {
                        const patchResult = applyJsonPatch(currentMetadata, normalizedOperations, true, false);
                        const nextMetadata = patchResult.newDocument;
                        if (!_.isObjectLike(nextMetadata) || Array.isArray(nextMetadata)) {
                            throw new ChatPatchValidationError('Metadata patch must produce an object root.');
                        }
                        return nextMetadata;
                    },
                    createHeader: (nextMeta) => createChatHeader(nextMeta),
                    expectedIntegrity: expected,
                    force,
                    ...resolved.repoOptions,
                },
            );
        } catch (err) {
            const classified = classifyChatPatchError(err);
            if (classified) {
                throw classified;
            }
            throwIfIntegrityConflict(err, expected ?? '');
        }

        if (!result.created) {
            notifyMetadataIntegrityRotation(resolved, result.previousIntegrity, result.integrity);
        }

        await afterChatWrite(owner, resolved, {
            integrity: result.integrity,
            contextLabel: resolved.isGroup ? 'group/meta/patch' : 'meta/patch',
        });

        return {
            applied: normalizedOperations.length,
            total_messages: result.totalMessages,
            created: result.created,
            integrity: result.integrity,
        };
    });
}
