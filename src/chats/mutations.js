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
    assertIntegrityMatchesExpected,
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
    buildIdempotentMessagePatchOperations,
    createChatHeader,
    isChatMessageLike,
    sanitizeOperationsAgainstLukerGenerationId,
    stripLukerGenerationIdFromMessage,
} from './transforms.js';

const metadataIntegrityRotationListeners = new Set();

/**
 * Registers a listener invoked whenever a metadata-only chat write (`updateMetadata`
 * or `patchMetadata`) rotates an existing chat's integrity without changing its body.
 * @param {(event: {
 *   handle: string,
 *   isGroup: boolean,
 *   charDir: string,
 *   name: string,
 *   groupId: string | undefined,
 *   previousIntegrity: string,
 *   nextIntegrity: string,
 * }) => void} listener
 * @returns {() => void}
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
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {{ chatData: object[], force?: boolean, isNewChat?: boolean, checkIntegrity?: boolean, allowHeaderless?: boolean, incomingGenerationId?: string, syncGate?: boolean }} options
 * @returns {Promise<{ integrity: string }>}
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
                existing = await repo.get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
            } catch (err) {
                if (err instanceof UnreadableResourceError) {
                    throw new ChatIntegrityConflictError({
                        currentIntegrity: '',
                        expectedIntegrity: slugFromHeader,
                    });
                }
                throw err;
            }
            if (existing && Array.isArray(existing.body) && existing.body.length > 0) {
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
                existing = await repo.get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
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
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {{ messages: object[], chatMetadata?: object, integrity?: string, force?: boolean, incomingGenerationId?: string, syncGate?: boolean }} options
 * @returns {Promise<{ appended: number, created: boolean, skipped?: number, matched_existing_generation_id?: boolean, integrity: string }>}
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
        const existing = await repo.get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);

        if (!existing) {
            assertIntegrityMatchesExpected(existing, slugRaw, force);
            const safeMeta = _.isObjectLike(chatMetadata) && !Array.isArray(chatMetadata) ? chatMetadata : {};
            const header = createChatHeader(safeMeta);
            const saved = await repo.save(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                header,
                cleanedMessages,
                null,
                resolved.repoOptions,
            );
            if (incomingId) {
                writeLastChatGenerationId(genIdKey, incomingId);
            }
            await afterChatWrite(owner, resolved, {
                header,
                body: cleanedMessages,
                integrity: saved.integrity,
                contextLabel: resolved.isGroup ? 'group/append' : 'append',
            });
            return {
                appended: cleanedMessages.length,
                created: true,
                integrity: saved.integrity,
            };
        }

        const existingBody = Array.isArray(existing.body) ? existing.body : [];
        const lastGenerationId = readLastChatGenerationId(genIdKey);
        const matchesExistingGenerationId = Boolean(
            incomingId
            && (
                (lastGenerationId && incomingId === lastGenerationId)
                || existingBody.some(msg => String(msg?.extra?.luker_generation_id || '').trim() === incomingId)
            ),
        );

        // Idempotent duplicate delivery of an already-persisted generation_id
        // must short-circuit BEFORE integrity validation so a client racing
        // server fallback persistence (which rotated integrity) receives 200
        // with the latest integrity instead of a spurious 409 conflict.
        if (matchesExistingGenerationId) {
            await afterChatWrite(owner, resolved, { skipBackup: true });
            return {
                appended: 0,
                created: false,
                skipped: cleanedMessages.length,
                matched_existing_generation_id: true,
                integrity: existing.integrity,
            };
        }

        assertIntegrityMatchesExpected(existing, slugRaw, force);

        const lastStoredMessage = existingBody.length > 0 ? existingBody[existingBody.length - 1] : null;
        const dedupedMessages = cleanedMessages.slice();

        while (dedupedMessages.length > 0) {
            const lastStoredStripped = isChatMessageLike(lastStoredMessage)
                ? stripLukerGenerationIdFromMessage(_.cloneDeep(lastStoredMessage))
                : null;
            if (lastStoredStripped && isChatMessageLike(dedupedMessages[0]) && _.isEqual(lastStoredStripped, dedupedMessages[0])) {
                dedupedMessages.shift();
                continue;
            }
            break;
        }

        if (dedupedMessages.length === 0) {
            await afterChatWrite(owner, resolved, { skipBackup: true });
            return {
                appended: 0,
                created: false,
                skipped: cleanedMessages.length,
                matched_existing_generation_id: false,
                integrity: existing.integrity,
            };
        }

        const mergedBody = existingBody.concat(dedupedMessages);
        const expectedForSave = !force ? (slugRaw || existing.integrity || null) : null;
        let saved;
        try {
            saved = await repo.save(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                existing.header,
                mergedBody,
                expectedForSave,
                resolved.repoOptions,
            );
        } catch (err) {
            throwIfIntegrityConflict(err, expectedForSave ?? '');
        }

        if (incomingId) {
            writeLastChatGenerationId(genIdKey, incomingId);
        }
        await afterChatWrite(owner, resolved, {
            header: existing.header,
            body: mergedBody,
            integrity: saved.integrity,
            contextLabel: resolved.isGroup ? 'group/append' : 'append',
        });

        return {
            appended: dedupedMessages.length,
            created: false,
            skipped: cleanedMessages.length - dedupedMessages.length,
            matched_existing_generation_id: false,
            integrity: saved.integrity,
        };
    });
}

/**
 * Applies RFC6902 patch operations to chat messages (and optionally header/body document pointers).
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {{ operations: object[] | object, chatMetadata?: object, integrity?: string, force?: boolean, incomingGenerationId?: string, allowMissing?: boolean, allowDocumentPointers?: boolean, syncGate?: boolean }} options
 * @returns {Promise<{ applied: number, total_messages: number, integrity: string }>}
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
        const existing = await repo.get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);

        if (!existing && !allowMissing) {
            throw new ChatValidationError('chat_not_found', 400);
        }

        assertIntegrityMatchesExpected(existing, slugRaw, force);

        const sanitizedOperations = sanitizeOperationsAgainstLukerGenerationId(normalizedOperations);
        if (sanitizedOperations.length === 0) {
            if (incomingId) {
                writeLastChatGenerationId(genIdKey, incomingId);
            }
            const currentIntegrity = existing ? (existing.integrity ?? '') : '';
            const totalMessages = Array.isArray(existing?.body) ? existing.body.length : 0;
            await afterChatWrite(owner, resolved, { skipBackup: true });
            return {
                applied: 0,
                total_messages: totalMessages,
                integrity: currentIntegrity,
            };
        }

        const mergedHeader = existing?.header && _.isObjectLike(existing.header) && !Array.isArray(existing.header)
            ? _.cloneDeep(existing.header)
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

        const currentMessages = Array.isArray(existing?.body) ? _.cloneDeep(existing.body) : [];
        const isMessageRelativePatch = !allowDocumentPointers || sanitizedOperations.every(operation =>
            typeof operation?.path === 'string'
            && (operation.path === '' || /^\/(?:0|[1-9]\d*|-)(?:\/|$)/.test(operation.path)));

        let nextHeader = mergedHeader;
        let nextMessages;
        let appliedCount;

        try {
            if (isMessageRelativePatch) {
                const idempotentOperations = buildIdempotentMessagePatchOperations(currentMessages, sanitizedOperations);
                const patchResult = applyJsonPatch(currentMessages, idempotentOperations, true, false);
                nextMessages = patchResult.newDocument;
                appliedCount = idempotentOperations.length;
            } else {
                const docSeed = { header: mergedHeader, body: currentMessages };
                const patchResult = applyJsonPatch(docSeed, sanitizedOperations, true, false);
                const patchedDoc = patchResult.newDocument;
                if (!_.isObjectLike(patchedDoc) || Array.isArray(patchedDoc)) {
                    throw new ChatPatchValidationError('Document patch must produce an object root.');
                }
                nextHeader = patchedDoc.header;
                nextMessages = patchedDoc.body;
                appliedCount = sanitizedOperations.length;
            }
        } catch (error) {
            const classified = classifyChatPatchError(error);
            if (classified) {
                throw classified;
            }
            throw error;
        }

        if (!_.isObjectLike(nextHeader) || Array.isArray(nextHeader)) {
            throw new ChatPatchValidationError('Document patch must retain an object header.');
        }
        if (!Array.isArray(nextMessages)) {
            throw new ChatPatchValidationError('Message patch must produce an array root.');
        }

        const expectedForSave = existing
            ? (!force ? (slugRaw || existing.integrity || null) : null)
            : null;
        let saved;
        try {
            saved = await repo.save(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                nextHeader,
                nextMessages,
                expectedForSave,
                resolved.repoOptions,
            );
        } catch (err) {
            throwIfIntegrityConflict(err, slugRaw || expectedForSave || '');
        }

        if (incomingId) {
            writeLastChatGenerationId(genIdKey, incomingId);
        }
        await afterChatWrite(owner, resolved, {
            header: nextHeader,
            body: nextMessages,
            integrity: saved.integrity,
            contextLabel: resolved.isGroup ? 'group/patch' : 'patch',
        });

        return {
            applied: appliedCount,
            total_messages: nextMessages.length,
            integrity: saved.integrity,
        };
    });
}

/**
 * Shallow-merges `chatMetadata` into a chat header (creating a header-only chat if absent).
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {{ chatMetadata: object, integrity?: string | null, force?: boolean, syncGate?: boolean }} options
 * @returns {Promise<{ updated: true, total_messages: number, created: boolean, integrity: string }>}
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
        const existing = await repo.get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);

        if (existing == null) {
            const newHeader = createChatHeader(chatMetadata);
            const saved = await repo.save(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                newHeader,
                [],
                null,
                resolved.repoOptions,
            );
            await afterChatWrite(owner, resolved, {
                header: newHeader,
                body: [],
                integrity: saved.integrity,
                contextLabel: resolved.isGroup ? 'group/meta' : 'meta',
            });
            return {
                updated: true,
                total_messages: 0,
                created: true,
                integrity: saved.integrity,
            };
        }

        const previousIntegrity = typeof existing.integrity === 'string' ? existing.integrity : '';
        const expected = (!force && slugRaw) ? slugRaw : null;
        let result;
        try {
            result = await repo.updateChatMetadata(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                chatMetadata,
                expected,
                resolved.repoOptions,
            );
        } catch (err) {
            throwIfIntegrityConflict(err, expected ?? '');
        }

        notifyMetadataIntegrityRotation(resolved, previousIntegrity, result.integrity);

        const mergedHeader = {
            ...(existing.header ?? {}),
            chat_metadata: {
                ...(_.isObjectLike(existing.header?.chat_metadata) ? existing.header.chat_metadata : {}),
                ...chatMetadata,
            },
        };
        const body = Array.isArray(existing.body) ? existing.body : [];

        await afterChatWrite(owner, resolved, {
            header: mergedHeader,
            body,
            integrity: result.integrity,
            contextLabel: resolved.isGroup ? 'group/meta' : 'meta',
        });

        return {
            updated: true,
            total_messages: body.length,
            created: false,
            integrity: result.integrity,
        };
    });
}

/**
 * Applies RFC6902 patch operations to `chat_metadata` (creating a header-only chat if absent).
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {{ operations: object[] | object, integrity?: string | null, force?: boolean, syncGate?: boolean }} options
 * @returns {Promise<{ applied: number, total_messages: number, created: boolean, integrity: string }>}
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
        const existing = await repo.get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);

        assertIntegrityMatchesExpected(existing, slugRaw, force);

        const currentMetadata = _.isObjectLike(existing?.header?.chat_metadata) && !Array.isArray(existing.header.chat_metadata)
            ? _.cloneDeep(existing.header.chat_metadata)
            : {};

        let nextMetadata;
        try {
            const patchResult = applyJsonPatch(currentMetadata, normalizedOperations, true, false);
            nextMetadata = patchResult.newDocument;
        } catch (error) {
            const classified = classifyChatPatchError(error);
            if (classified) {
                throw classified;
            }
            throw error;
        }

        if (!_.isObjectLike(nextMetadata) || Array.isArray(nextMetadata)) {
            throw new ChatPatchValidationError('Metadata patch must produce an object root.');
        }

        if (existing == null) {
            const newHeader = createChatHeader(nextMetadata);
            const saved = await repo.save(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                newHeader,
                [],
                null,
                resolved.repoOptions,
            );
            await afterChatWrite(owner, resolved, {
                header: newHeader,
                body: [],
                integrity: saved.integrity,
                contextLabel: resolved.isGroup ? 'group/meta/patch' : 'meta/patch',
            });
            return {
                applied: normalizedOperations.length,
                total_messages: 0,
                created: true,
                integrity: saved.integrity,
            };
        }

        const previousIntegrity = typeof existing.integrity === 'string' ? existing.integrity : '';
        const expected = !force ? (slugRaw || existing.integrity || null) : null;
        const newHeader = { ...(existing.header ?? {}), chat_metadata: nextMetadata };
        const body = Array.isArray(existing.body) ? existing.body : [];
        let result;
        try {
            result = await repo.save(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                newHeader,
                body,
                expected,
                resolved.repoOptions,
            );
        } catch (err) {
            throwIfIntegrityConflict(err, expected ?? '');
        }

        notifyMetadataIntegrityRotation(resolved, previousIntegrity, result.integrity);

        await afterChatWrite(owner, resolved, {
            header: newHeader,
            body,
            integrity: result.integrity,
            contextLabel: resolved.isGroup ? 'group/meta/patch' : 'meta/patch',
        });

        return {
            applied: normalizedOperations.length,
            total_messages: body.length,
            created: false,
            integrity: result.integrity,
        };
    });
}
