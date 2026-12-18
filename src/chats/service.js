import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import sanitize from 'sanitize-filename';
import _ from 'lodash';

import { applyPatch as applyJsonPatch } from '../../public/scripts/util/fast-json-patch.js';
import { readCharacterChatPointer, resolveCharacterCardPath, writeCharacterChatPointer } from '../characters/chat-pointer.js';
import { CharacterValidationError } from '../characters/errors.js';
import { withCharacterFileLocks } from '../characters/locks.js';
import { getChatRepo, getGroupRepo, getSettingsRepo, getStorageEngine, getWorldInfoRepo } from '../storage/index.js';
import { ConflictError, NotFoundError, UnreadableResourceError } from '../storage/errors.js';
import { assertSafeRepoName, stripJsonlExt } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { resolveWorldIdentityKey, withCompositeWorldMutation, withWorldReferenceOperation } from '../storage/world-reference-coordination.js';
import { runGatedWrite } from '../sync/in-progress-gate.js';
import { rollbackStagedTrashEntry, stageTrashEntry } from '../trash/service.js';
import { clientRelativePath, formatBytes, humanizedDateTime, isPathUnderParent } from '../util.js';
import {
    ChatIntegrityConflictError,
    ChatPatchValidationError,
    ChatValidationError,
    classifyChatPatchError,
} from './errors.js';
import { isChatIntegrityCheckEnabled, scheduleChatBackup } from './backups.js';
import {
    formatChatExport,
    parseCharacterJsonImport,
    parseCharacterJsonlImport,
    parseGroupJsonlImport,
} from './importers.js';
import {
    deleteRecentChatIndexEntry,
    ensureRecentChatIndex,
    getReadyRecentChatIndexEntry,
    invalidateRecentChatIndex,
    refreshRecentChatIndexEntry,
} from './recent-index.js';
import {
    applyChatStatePatch,
    buildIdempotentMessagePatchOperations,
    buildMergedBodyAndHeader,
    buildSplitSegments,
    createChatHeader,
    getPreviewMessage,
    getRecentChatSortTime,
    isChatMessageLike,
    normalizeChatStateNamespace,
    normalizeRecentChatSortTime,
    resolveAvailableTargetName,
    resolveAvatarDirectoryName,
    sanitizeOperationsAgainstLukerGenerationId,
    stripLukerGenerationIdFromMessage,
} from './transforms.js';

const LAST_GENERATION_ID_TTL_MS = 60_000;
const lastChatGenerationIdByPath = new Map();

function readLastChatGenerationId(cacheKey) {
    if (!cacheKey) {
        return '';
    }
    const entry = lastChatGenerationIdByPath.get(cacheKey);
    return entry && typeof entry.value === 'string' ? entry.value : '';
}

function writeLastChatGenerationId(cacheKey, generationId) {
    const safeId = typeof generationId === 'string' ? generationId.trim() : '';
    if (!safeId || !cacheKey) {
        return;
    }

    const previous = lastChatGenerationIdByPath.get(cacheKey);
    if (previous?.timer) {
        clearTimeout(previous.timer);
    }

    const timer = setTimeout(() => {
        const current = lastChatGenerationIdByPath.get(cacheKey);
        if (current && current.timer === timer) {
            lastChatGenerationIdByPath.delete(cacheKey);
        }
    }, LAST_GENERATION_ID_TTL_MS);

    if (typeof timer.unref === 'function') {
        timer.unref();
    }
    lastChatGenerationIdByPath.set(cacheKey, { value: safeId, timer });
}

function getGenerationIdCacheKey(resolved) {
    if (resolved.logicalFilePath) {
        return path.resolve(resolved.logicalFilePath);
    }
    return `repo:${resolved.handle}:${resolved.isGroup ? 'group' : 'char'}:${resolved.charDir}:${resolved.name}`;
}

function resolveHandle(owner) {
    const handle = String(owner?.handle || '').trim();
    if (!handle) {
        throw new ChatValidationError('invalid_owner', 400);
    }
    return handle;
}

function hasUnsafePathToken(value) {
    return value === '.' || value === '..' || /[/\\\x00]/.test(value);
}

function resolveCharDirectory(rawCharDir, rawAvatarUrl) {
    if (rawCharDir !== undefined && rawCharDir !== null && String(rawCharDir).trim() !== '') {
        const charDir = String(rawCharDir).trim();
        if (hasUnsafePathToken(charDir)) {
            throw new ChatValidationError('invalid_target', 400);
        }
        return charDir;
    }

    if (rawAvatarUrl !== undefined && rawAvatarUrl !== null) {
        const rawAvatar = String(rawAvatarUrl).trim();
        if (!rawAvatar || /[/\\\x00]/.test(rawAvatar)) {
            throw new ChatValidationError('invalid_target', 400);
        }
        const resolved = resolveAvatarDirectoryName(rawAvatar);
        if (!resolved || hasUnsafePathToken(resolved)) {
            throw new ChatValidationError('invalid_target', 400);
        }
        return resolved;
    }

    throw new ChatValidationError('invalid_target', 400);
}

function resolveIndexAvatar(charDir, rawAvatarUrl) {
    if (rawAvatarUrl !== undefined && rawAvatarUrl !== null) {
        const rawAvatar = String(rawAvatarUrl).trim();
        if (
            rawAvatar
            && !hasUnsafePathToken(rawAvatar)
            && /\.png$/i.test(rawAvatar)
            && resolveAvatarDirectoryName(rawAvatar) === charDir
        ) {
            return rawAvatar;
        }
    }
    return `${charDir}.png`;
}

function normalizeOperations(operations) {
    if (Array.isArray(operations)) {
        return operations;
    }
    if (_.isObjectLike(operations)) {
        return [operations];
    }
    return [];
}

function throwIfIntegrityConflict(err, fallbackExpected = '') {
    if (err instanceof ConflictError && err.code === 'integrity_mismatch') {
        throw new ChatIntegrityConflictError({
            currentIntegrity: typeof err.details?.actual === 'string' ? err.details.actual : '',
            expectedIntegrity: typeof err.details?.expected === 'string' ? err.details.expected : fallbackExpected,
        });
    }
    throw err;
}

function assertIntegrityMatchesExpected(existing, expectedSlug, force) {
    if (!existing || !expectedSlug || force) {
        return;
    }
    const actual = typeof existing.integrity === 'string' ? existing.integrity : '';
    if (!actual || actual !== expectedSlug) {
        throw new ChatIntegrityConflictError({
            currentIntegrity: actual,
            expectedIntegrity: expectedSlug,
        });
    }
}

async function withOptionalSyncGate(owner, syncGate, fn) {
    const userRoot = owner?.directories?.root;
    if (syncGate !== false && typeof userRoot === 'string' && userRoot.length > 0) {
        const handle = String(owner?.handle || '').trim() || null;
        return runGatedWrite({ userRoot, handle }, fn);
    }
    return fn();
}

async function afterChatWrite(
    owner,
    targetMeta,
    { header, body, integrity, contextLabel = 'write', skipBackup = false, indexOverrides } = {},
) {
    if (!skipBackup && owner?.directories?.backups && targetMeta.backupName) {
        scheduleChatBackup({
            handle: targetMeta.handle,
            backupName: targetMeta.backupName,
            backupDirectory: owner.directories.backups,
            header,
            body,
            integrity,
            contextLabel,
        });
    }

    if (targetMeta.logicalFilePath) {
        const overrides = indexOverrides ?? targetMeta.indexOverrides ?? {};
        await refreshRecentChatIndexEntry(owner, targetMeta.logicalFilePath, overrides);
        if (targetMeta.isGroup && !overrides.group) {
            const refreshed = await getReadyRecentChatIndexEntry(owner, targetMeta.logicalFilePath);
            if (!refreshed) {
                await refreshRecentChatIndexEntry(owner, targetMeta.logicalFilePath, { group: targetMeta.name });
            }
        }
    }
}

async function appendChatNamesToGroup(handle, parentGroupId, chatNames) {
    if (!parentGroupId || !Array.isArray(chatNames) || chatNames.length === 0) {
        return;
    }
    const groupRepo = getGroupRepo();
    const group = await groupRepo.get(handle, parentGroupId);
    if (!group || typeof group !== 'object') {
        return;
    }
    const existing = Array.isArray(group.chats) ? group.chats.map(String) : [];
    const seen = new Set(existing);
    const merged = [...existing];
    for (const name of chatNames) {
        const safe = String(name);
        if (safe && !seen.has(safe)) {
            merged.push(safe);
            seen.add(safe);
        }
    }
    if (merged.length === existing.length) {
        return;
    }
    await groupRepo.save(handle, parentGroupId, { ...group, chats: merged });
}

/**
 * Resolves a character or group chat target into repository keys and logical paths.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @returns {{
 *   handle: string,
 *   isGroup: boolean,
 *   charDir: string,
 *   name: string,
 *   groupId: string | undefined,
 *   repoOptions: { isGroup: boolean, groupId?: string },
 *   logicalFilePath: string,
 *   backupName: string,
 *   indexOverrides: { avatar?: string, group?: string },
 * }}
 */
export function resolveChatTarget(owner, target) {
    const handle = resolveHandle(owner);
    const directories = owner?.directories || {};
    const isGroup = Boolean(target?.isGroup ?? target?.is_group);

    if (isGroup) {
        const rawName = target?.groupId
            ?? target?.id
            ?? target?.name
            ?? target?.fileName
            ?? target?.file_name
            ?? target?.file
            ?? target?.chatfile;
        const name = stripJsonlExt(rawName);
        if (!name || hasUnsafePathToken(name)) {
            throw new ChatValidationError('invalid_target', 400);
        }

        const safeFile = sanitize(`${name}.jsonl`) || `${name}.jsonl`;
        const groupChatsDir = String(directories.groupChats || '');
        const logicalFilePath = groupChatsDir ? path.join(groupChatsDir, safeFile) : '';
        if (groupChatsDir && !isPathUnderParent(groupChatsDir, logicalFilePath)) {
            throw new ChatValidationError('invalid_target', 400);
        }

        const parentGroup = String(target?.parentGroupId ?? target?.group ?? '').trim();
        return {
            handle,
            isGroup: true,
            charDir: '',
            name,
            groupId: name,
            repoOptions: { isGroup: true, groupId: name },
            logicalFilePath,
            backupName: name,
            indexOverrides: parentGroup ? { group: parentGroup } : {},
        };
    }

    const rawAvatarUrl = target?.avatarUrl ?? target?.avatar_url;
    const charDir = resolveCharDirectory(
        target?.charDir ?? target?.char_dir,
        rawAvatarUrl,
    );
    const rawName = target?.name
        ?? target?.fileName
        ?? target?.file_name
        ?? target?.chatfile
        ?? target?.file;
    const name = stripJsonlExt(rawName);
    if (!name || hasUnsafePathToken(name)) {
        throw new ChatValidationError('invalid_target', 400);
    }

    const chatsDir = String(directories.chats || '');
    const charFolderPath = chatsDir ? path.join(chatsDir, charDir) : '';
    const safeFile = sanitize(`${name}.jsonl`) || `${name}.jsonl`;
    const logicalFilePath = charFolderPath ? path.join(charFolderPath, safeFile) : '';
    if (chatsDir && (!isPathUnderParent(chatsDir, charFolderPath) || !isPathUnderParent(charFolderPath, logicalFilePath))) {
        throw new ChatValidationError('invalid_target', 400);
    }

    return {
        handle,
        isGroup: false,
        charDir,
        name,
        groupId: undefined,
        repoOptions: { isGroup: false },
        logicalFilePath,
        backupName: charDir,
        indexOverrides: { avatar: resolveIndexAvatar(charDir, rawAvatarUrl) },
    };
}

/**
 * Reads a full chat document from the repository. Propagates UnreadableResourceError untouched.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @returns {Promise<{ header: object, body: object[], integrity: string, updatedAt: number, createdAt: number } | null>}
 */
export async function getChat(owner, target) {
    const resolved = resolveChatTarget(owner, target);
    const chat = await getChatRepo().get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
    if (!chat) {
        return null;
    }
    return {
        header: chat.header,
        body: chat.body,
        integrity: chat.integrity,
        updatedAt: chat.updatedAt,
        createdAt: chat.createdAt,
    };
}

/**
 * Reads lightweight summary metadata for a character or group chat.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @returns {Promise<import('./transforms.js').ChatInfo | null>}
 */
export async function getChatSummary(owner, target) {
    const resolved = resolveChatTarget(owner, target);
    const info = await getChatRepo().getInfo(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
    if (info == null) {
        return null;
    }
    const lastMessage = info.lastMessage;
    const last_mes = lastMessage?.send_date || new Date(info.updatedAt).toISOString();
    return {
        file_id: resolved.name,
        file_name: `${resolved.name}.jsonl`,
        file_size: formatBytes(info.byteSize),
        chat_items: info.messageCount,
        mes: lastMessage?.mes || '[The chat is empty]',
        last_mes,
        sort_time: normalizeRecentChatSortTime(last_mes, info.updatedAt),
    };
}

/**
 * Searches chats scoped to a character directory or a parent group id.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ query?: string, charDir?: string, groupId?: string }} options
 * @returns {Promise<Array<{ file_name: string, file_size: string, message_count: number, last_mes: string, preview_message: string }>>}
 */
export async function searchChats(owner, { query, charDir, groupId } = {}) {
    const handle = resolveHandle(owner);
    const repo = getChatRepo();

    let candidates = [];
    if (groupId) {
        const group = await getGroupRepo().get(handle, String(groupId));
        const groupChatIds = new Set(Array.isArray(group?.chats) ? group.chats.map(String) : []);
        if (groupChatIds.size > 0) {
            const allGroupChats = await repo.listAllGroupChats(handle, { orderBy: 'updatedAt' });
            candidates = allGroupChats.filter(entry => groupChatIds.has(String(entry.key.name)));
        }
    } else if (charDir !== undefined && charDir !== null && String(charDir).trim() !== '') {
        const safeCharDir = resolveCharDirectory(charDir, null);
        if (owner?.directories?.chats && !isPathUnderParent(owner.directories.chats, path.join(owner.directories.chats, safeCharDir))) {
            throw new ChatValidationError('invalid_target', 400);
        }
        candidates = await repo.listForCharacter(handle, safeCharDir, { orderBy: 'updatedAt' });
    } else {
        return [];
    }

    const fragments = query ? String(query).trim().toLowerCase().split(/\s+/).filter(Boolean) : [];
    const hasTextMatch = (textArray) => {
        if (fragments.length === 0) {
            return true;
        }
        return fragments.every(fragment =>
            textArray.some(text => String(text ?? '').toLowerCase().includes(fragment)));
    };

    const results = [];
    for (const entry of candidates) {
        const chat = await repo.get(handle, entry.key.charDir, entry.key.name, {
            isGroup: entry.key.isGroup,
            groupId: entry.key.groupId,
        });
        if (chat == null) {
            continue;
        }

        const body = Array.isArray(chat.body) ? chat.body : [];
        const messageCount = body.length;
        const last = body.length > 0 ? body[body.length - 1] : null;
        const allText = body.map(m => m?.mes ?? '');

        const matchedByText = hasTextMatch(allText);
        const matchedByName = hasTextMatch([entry.key.name]);
        const matched = matchedByText || matchedByName;

        if (!matched) {
            continue;
        }
        if (query && messageCount === 0 && !matchedByName) {
            continue;
        }

        const serializedSize = Buffer.byteLength(
            (chat.header ? JSON.stringify(chat.header) : '') +
            (body.length ? '\n' + body.map(m => JSON.stringify(m)).join('\n') : ''),
            'utf8',
        );

        results.push({
            file_name: `${entry.key.name}.jsonl`,
            file_size: formatBytes(serializedSize),
            message_count: messageCount,
            last_mes: last?.send_date || new Date(entry.updatedAt).toISOString(),
            preview_message: getPreviewMessage(last?.mes || ''),
        });
    }

    return results;
}

/**
 * Returns sorted recent chat entries, elevating pinned items first.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ pinned?: Array<object>, max?: number }} [options]
 * @returns {Promise<Array<object>>}
 */
export async function getRecentChats(owner, { pinned = [], max } = {}) {
    resolveHandle(owner);
    const pinnedChats = Array.isArray(pinned) ? pinned : [];
    const requestedMax = Number.parseInt(String(max ?? ''), 10);
    const requested = Number.isFinite(requestedMax) && requestedMax > 0 ? requestedMax : Number.MAX_SAFE_INTEGER;
    const limit = requested + pinnedChats.length;

    const entries = await ensureRecentChatIndex(owner);
    const recentChats = Array.from(entries.values());
    const isPinned = (chatFile) => pinnedChats.some(p => p?.file_name === chatFile.file_name
        && ((Boolean(p?.avatar) && p.avatar === chatFile.avatar)
            || (Boolean(p?.group) && p.group === chatFile.group)));

    const sortedChats = recentChats.sort((a, b) => {
        const isAPinned = isPinned(a);
        const isBPinned = isPinned(b);

        if (isAPinned && !isBPinned) return -1;
        if (!isAPinned && isBPinned) return 1;

        return getRecentChatSortTime(b) - getRecentChatSortTime(a);
    }).slice(0, limit);

    return sortedChats.filter(chatFile => chatFile.file_name);
}

/**
 * Exports a chat document formatted as JSONL or plain text.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {string} format
 * @returns {Promise<{ contentType: string, content: string } | null>}
 */
export async function exportChat(owner, target, format) {
    const resolved = resolveChatTarget(owner, target);
    const chat = await getChatRepo().get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
    if (chat == null) {
        return null;
    }
    return formatChatExport(chat, format);
}

/**
 * Reads a single namespaced state document bound to a chat.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {string} namespace
 * @returns {Promise<object | null>}
 */
export async function getChatState(owner, target, namespace) {
    const resolved = resolveChatTarget(owner, target);
    const safeNamespace = normalizeChatStateNamespace(namespace);
    if (!safeNamespace) {
        throw new ChatValidationError('invalid_namespace', 400);
    }
    return getChatRepo().getState(
        resolved.handle,
        resolved.charDir,
        resolved.name,
        safeNamespace,
        resolved.repoOptions,
    );
}

/**
 * Reads multiple namespaced state documents bound to a chat in one transaction.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {string[]} namespaces
 * @returns {Promise<Record<string, object | null>>}
 */
export async function getChatStateBatch(owner, target, namespaces) {
    const resolved = resolveChatTarget(owner, target);
    const safeNamespaces = [...new Set(
        (Array.isArray(namespaces) ? namespaces : [])
            .map(ns => normalizeChatStateNamespace(ns))
            .filter(Boolean),
    )];
    if (safeNamespaces.length === 0) {
        throw new ChatValidationError('invalid_namespaces', 400);
    }
    return getChatRepo().getStateBatch(
        resolved.handle,
        resolved.charDir,
        resolved.name,
        safeNamespaces,
        resolved.repoOptions,
    );
}

/**
 * Saves a full chat payload with integrity checking, backup scheduling, and index refresh.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {{ chatData: object[], force?: boolean, checkIntegrity?: boolean, allowHeaderless?: boolean, syncGate?: boolean }} options
 * @returns {Promise<{ integrity: string }>}
 */
export async function saveChat(
    owner,
    target,
    { chatData, force = false, checkIntegrity = true, allowHeaderless = false, syncGate = true } = {},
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

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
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

        assertIntegrityMatchesExpected(existing, slugRaw, force);

        if (!existing) {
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
        const lastStoredMessage = existingBody.length > 0 ? existingBody[existingBody.length - 1] : null;
        const lastGenerationId = readLastChatGenerationId(genIdKey);
        const dedupedMessages = cleanedMessages.slice();
        let matchedExistingGenerationId = false;

        while (dedupedMessages.length > 0) {
            const lastStoredStripped = isChatMessageLike(lastStoredMessage)
                ? stripLukerGenerationIdFromMessage(_.cloneDeep(lastStoredMessage))
                : null;
            if (lastStoredStripped && isChatMessageLike(dedupedMessages[0]) && _.isEqual(lastStoredStripped, dedupedMessages[0])) {
                dedupedMessages.shift();
                continue;
            }
            if (!lastGenerationId || !incomingId || incomingId !== lastGenerationId) {
                break;
            }
            matchedExistingGenerationId = true;
            dedupedMessages.shift();
        }

        if (dedupedMessages.length === 0) {
            await afterChatWrite(owner, resolved, { skipBackup: true });
            return {
                appended: 0,
                created: false,
                skipped: cleanedMessages.length,
                matched_existing_generation_id: matchedExistingGenerationId,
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
            matched_existing_generation_id: matchedExistingGenerationId,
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

/**
 * Merges ordered slices from one or more chats into a new chat, updating group membership, backups, and index.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ isGroup?: boolean, charDir?: string, avatarUrl?: string, parentGroupId?: string, segments: Array<{ source: string, range?: [number, number] }>, targetName: string, syncGate?: boolean }} options
 * @returns {Promise<{ file_name: string }>}
 */
export async function mergeChats(
    owner,
    { isGroup = false, charDir = '', avatarUrl = '', parentGroupId = '', segments, targetName, syncGate = true } = {},
) {
    const handle = resolveHandle(owner);
    const groupMode = Boolean(isGroup);
    const resolvedCharDir = groupMode ? '' : resolveCharDirectory(charDir, avatarUrl || null);

    if (!Array.isArray(segments) || segments.length === 0) {
        throw new ChatValidationError('segments_required', 400);
    }
    const desiredRaw = String(targetName ?? '').trim();
    if (!desiredRaw) {
        throw new ChatValidationError('target_name_required', 400);
    }

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        const distinctSources = Array.from(new Set(segments.map(s => String((s && s.source) || ''))));
        const sourcesMap = new Map();

        for (const srcName of distinctSources) {
            if (!srcName) {
                throw new ChatValidationError('source_required', 400);
            }
            const safeSrc = sanitize(stripJsonlExt(srcName));
            if (!safeSrc) {
                throw new ChatValidationError(`source_not_found:${srcName}`, 404);
            }
            const src = await repo.get(
                handle,
                resolvedCharDir,
                safeSrc,
                groupMode ? { isGroup: true, groupId: safeSrc } : { isGroup: false },
            );
            if (!src) {
                throw new ChatValidationError(`source_not_found:${srcName}`, 404);
            }
            sourcesMap.set(srcName, src);
        }

        const built = buildMergedBodyAndHeader(sourcesMap, segments, new Date().toISOString());
        const safeDesired = sanitize(stripJsonlExt(desiredRaw));
        if (!safeDesired) {
            throw new ChatValidationError('target_name_invalid', 400);
        }

        const finalName = await resolveAvailableTargetName(
            repo,
            handle,
            resolvedCharDir,
            safeDesired,
            { isGroup: groupMode },
        );
        const targetMeta = resolveChatTarget(
            owner,
            groupMode
                ? { isGroup: true, groupId: finalName, parentGroupId }
                : { isGroup: false, charDir: resolvedCharDir, avatarUrl, name: finalName },
        );

        const saved = await repo.save(
            handle,
            resolvedCharDir,
            finalName,
            built.header,
            built.body,
            null,
            targetMeta.repoOptions,
        );

        if (groupMode && parentGroupId) {
            await appendChatNamesToGroup(handle, String(parentGroupId), [finalName]);
        }

        await afterChatWrite(owner, targetMeta, {
            header: built.header,
            body: built.body,
            integrity: saved.integrity,
            contextLabel: groupMode ? 'group/merge' : 'merge',
            indexOverrides: groupMode
                ? { group: String(parentGroupId || finalName) }
                : targetMeta.indexOverrides,
        });

        return { file_name: finalName };
    });
}

/**
 * Splits a source chat at `splitPoints` into multiple chats, registering group membership, backups, and index even on partial failure.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ isGroup?: boolean, charDir?: string, avatarUrl?: string, parentGroupId?: string, sourceName: string, splitPoints: number[], targetNames?: string[] | null, syncGate?: boolean }} options
 * @returns {Promise<{ new_chats: Array<{ file_name: string }> }>}
 */
export async function splitChat(
    owner,
    { isGroup = false, charDir = '', avatarUrl = '', parentGroupId = '', sourceName, splitPoints, targetNames, syncGate = true } = {},
) {
    const handle = resolveHandle(owner);
    const groupMode = Boolean(isGroup);
    const resolvedCharDir = groupMode ? '' : resolveCharDirectory(charDir, avatarUrl || null);

    if (!sourceName || !Array.isArray(splitPoints)) {
        throw new ChatValidationError('invalid_split_params', 400);
    }

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        const safeSrc = sanitize(stripJsonlExt(String(sourceName)));
        const source = safeSrc
            ? await repo.get(
                handle,
                resolvedCharDir,
                safeSrc,
                groupMode ? { isGroup: true, groupId: safeSrc } : { isGroup: false },
            )
            : null;
        if (!source) {
            throw new ChatValidationError('source_not_found', 404);
        }

        const plans = buildSplitSegments(source, splitPoints, targetNames, new Date().toISOString(), safeSrc);

        const newChats = [];
        const partialWrites = [];
        const writtenEntries = [];
        let writeError = null;

        for (const plan of plans) {
            const safeDesired = sanitize(stripJsonlExt(plan.requestedName));
            try {
                if (!safeDesired) {
                    throw new ChatValidationError('target_name_invalid', 400);
                }
                const finalName = await resolveAvailableTargetName(
                    repo,
                    handle,
                    resolvedCharDir,
                    safeDesired,
                    { isGroup: groupMode },
                );
                const targetMeta = resolveChatTarget(
                    owner,
                    groupMode
                        ? { isGroup: true, groupId: finalName, parentGroupId }
                        : { isGroup: false, charDir: resolvedCharDir, avatarUrl, name: finalName },
                );
                const saved = await repo.save(
                    handle,
                    resolvedCharDir,
                    finalName,
                    plan.header,
                    plan.body,
                    null,
                    targetMeta.repoOptions,
                );
                newChats.push({ file_name: finalName });
                partialWrites.push(finalName);
                writtenEntries.push({
                    targetMeta,
                    header: plan.header,
                    body: plan.body,
                    integrity: saved.integrity,
                    finalName,
                });
            } catch (err) {
                writeError = err;
                break;
            }
        }

        if (groupMode && parentGroupId && partialWrites.length > 0) {
            try {
                await appendChatNamesToGroup(handle, String(parentGroupId), partialWrites);
            } catch (groupErr) {
                console.error('splitChat appendChatNamesToGroup failed', groupErr);
            }
        }

        for (const entry of writtenEntries) {
            await afterChatWrite(owner, entry.targetMeta, {
                header: entry.header,
                body: entry.body,
                integrity: entry.integrity,
                contextLabel: groupMode ? 'group/split' : 'split',
                indexOverrides: groupMode
                    ? { group: String(parentGroupId || entry.finalName) }
                    : entry.targetMeta.indexOverrides,
            });
        }

        if (writeError) {
            if (partialWrites.length > 0 && typeof writeError === 'object' && writeError !== null) {
                writeError.partialWrites = partialWrites;
            }
            throw writeError;
        }

        return { new_chats: newChats };
    });
}

/**
 * Renames a character or group chat and updates the recent-chat index preserving group association.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ isGroup?: boolean, charDir?: string, originalName: string, renamedName: string, avatar?: string, syncGate?: boolean }} options
 * @returns {Promise<{ sanitizedFileName: string }>}
 */
export async function renameChat(
    owner,
    { isGroup = false, charDir = '', originalName, renamedName, avatar = '', syncGate = true } = {},
) {
    const handle = resolveHandle(owner);
    const directories = owner?.directories || {};
    const groupMode = Boolean(isGroup);
    const resolvedCharDir = groupMode ? '' : resolveCharDirectory(charDir, avatar);

    const originalBase = stripJsonlExt(String(originalName ?? ''));
    const renamedBase = stripJsonlExt(String(renamedName ?? ''));
    if (!originalBase || !renamedBase) {
        throw new ChatValidationError('invalid_name', 400);
    }

    const oldName = sanitize(originalBase);
    const newName = sanitize(renamedBase);
    if (!oldName || !newName || hasUnsafePathToken(oldName) || hasUnsafePathToken(newName)) {
        throw new ChatValidationError('invalid_name', 400);
    }
    const safeOriginal = `${oldName}.jsonl`;
    const safeRenamed = `${newName}.jsonl`;

    const folderPath = groupMode
        ? String(directories.groupChats || '')
        : (directories.chats ? path.join(directories.chats, resolvedCharDir) : '');
    if (!groupMode && directories.chats && !isPathUnderParent(directories.chats, folderPath)) {
        throw new ChatValidationError('invalid_request', 400);
    }

    const oldLogicalPath = folderPath ? path.join(folderPath, safeOriginal) : '';
    const newLogicalPath = folderPath ? path.join(folderPath, safeRenamed) : '';

    return withOptionalSyncGate(owner, syncGate, async () => {
        const previousRecentEntry = oldLogicalPath
            ? await getReadyRecentChatIndexEntry(owner, oldLogicalPath)
            : null;

        const repo = getChatRepo();
        const oldGroupId = groupMode ? oldName : undefined;
        const newGroupId = groupMode ? newName : undefined;

        const existing = await repo.exists(handle, resolvedCharDir, oldName, {
            isGroup: groupMode,
            groupId: oldGroupId,
        });
        if (!existing) {
            throw new ChatValidationError('chat_not_found', 400);
        }

        const collision = await repo.exists(handle, resolvedCharDir, newName, {
            isGroup: groupMode,
            groupId: newGroupId,
        });
        if (collision) {
            throw new ChatValidationError('target_name_exists', 400);
        }

        await repo.rename(handle, resolvedCharDir, oldName, newName, {
            isGroup: groupMode,
            groupId: oldGroupId,
        });

        if (oldLogicalPath) {
            await deleteRecentChatIndexEntry(owner, oldLogicalPath);
        }
        if (newLogicalPath) {
            const avatarOverride = groupMode ? '' : resolveIndexAvatar(resolvedCharDir, avatar);
            const groupOverride = groupMode ? String(previousRecentEntry?.group || '') : '';
            await refreshRecentChatIndexEntry(owner, newLogicalPath, {
                avatar: avatarOverride,
                group: groupOverride,
            });
            if (groupMode && !groupOverride && !(await getReadyRecentChatIndexEntry(owner, newLogicalPath))) {
                await refreshRecentChatIndexEntry(owner, newLogicalPath, { group: newName });
            }
        }

        return { sanitizedFileName: newName };
    });
}

/**
 * Updates character message names across all chats of a character and optionally
 * renames auto-generated chat files carrying the previous display-name prefix.
 * Runs server-side against ChatRepo so large chat histories do not round-trip
 * through the browser.
 *
 * @param {{ handle: string, directories?: object }} owner
 * @param {{
 *   avatarUrl: string,
 *   newName: string,
 *   previousDisplayName?: string,
 *   renameChatFiles?: boolean,
 *   activeChat?: string,
 *   syncGate?: boolean,
 * }} options
 * @returns {Promise<{
 *   updatedCount: number,
 *   renamedFiles: Array<{ oldBase: string, newBase: string, oldFileName: string, newFileName: string }>,
 *   failedFiles: Array<{ file_name: string, error: string }>,
 *   renamedActiveChat: string | null,
 * }>}
 */
export async function renameCharacterChats(
    owner,
    {
        avatarUrl,
        newName,
        previousDisplayName = '',
        renameChatFiles = false,
        activeChat = '',
        syncGate = true,
    } = {},
) {
    const handle = resolveHandle(owner);
    const charDir = resolveCharDirectory('', avatarUrl);
    const targetName = typeof newName === 'string' ? newName : '';
    if (!charDir || !targetName) {
        throw new ChatValidationError('invalid_request', 400);
    }

    const oldPrefix = renameChatFiles && typeof previousDisplayName === 'string' && previousDisplayName
        ? `${previousDisplayName} - `
        : '';
    const activeChatBase = stripJsonlExt(String(activeChat ?? '').trim());

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        const entries = await repo.listForCharacter(handle, charDir, { orderBy: 'name' });
        let updatedCount = 0;
        const renamedFiles = [];
        const failedFiles = [];
        let renamedActiveChat = null;

        for (const entry of entries) {
            const chatName = entry?.key?.name;
            if (!chatName) {
                continue;
            }

            try {
                const existing = await repo.get(handle, charDir, chatName, { isGroup: false });
                if (!existing || !Array.isArray(existing.body)) {
                    continue;
                }

                let changed = false;
                const nextBody = existing.body.map((message) => {
                    if (!message || typeof message !== 'object') {
                        return message;
                    }
                    if (message.is_user || message.is_system || message.extra?.type === 'narrator') {
                        return message;
                    }
                    if (message.name === undefined || message.name === targetName) {
                        return message;
                    }
                    changed = true;
                    return { ...message, name: targetName };
                });

                const shouldRenameFile = Boolean(oldPrefix && chatName.startsWith(oldPrefix));
                const renamedBase = shouldRenameFile
                    ? `${targetName} - ${chatName.slice(oldPrefix.length)}`
                    : '';
                const willRenameFile = Boolean(shouldRenameFile && renamedBase && renamedBase !== chatName);
                let savedIntegrity = existing.integrity ?? '';

                if (changed) {
                    const saved = await repo.save(
                        handle,
                        charDir,
                        chatName,
                        existing.header,
                        nextBody,
                        existing.integrity || null,
                        { isGroup: false },
                    );
                    savedIntegrity = saved.integrity;
                    updatedCount += 1;
                }

                const refreshUnrenamedIndex = async () => {
                    if (!changed) return;
                    const targetMeta = resolveChatTarget(owner, {
                        isGroup: false,
                        charDir,
                        avatarUrl,
                        fileName: chatName,
                    });
                    await afterChatWrite(owner, targetMeta, {
                        header: existing.header,
                        body: nextBody,
                        integrity: savedIntegrity,
                        contextLabel: 'rename-character',
                        skipBackup: true,
                    });
                };

                if (willRenameFile) {
                    try {
                        const { sanitizedFileName } = await renameChat(owner, {
                            isGroup: false,
                            charDir,
                            originalName: chatName,
                            renamedName: renamedBase,
                            avatar: avatarUrl,
                            syncGate: false,
                        });
                        renamedFiles.push({
                            oldBase: chatName,
                            newBase: sanitizedFileName,
                            oldFileName: `${chatName}.jsonl`,
                            newFileName: `${sanitizedFileName}.jsonl`,
                        });
                        if (activeChatBase && chatName === activeChatBase) {
                            renamedActiveChat = sanitizedFileName;
                        }
                    } catch (renameError) {
                        await refreshUnrenamedIndex();
                        throw renameError;
                    }
                } else {
                    await refreshUnrenamedIndex();
                }
            } catch (error) {
                console.error(`Failed to update past chat '${chatName}' for renamed character '${avatarUrl}':`, error);
                failedFiles.push({
                    file_name: `${chatName}.jsonl`,
                    error: String(error?.message || error || ''),
                });
            }
        }

        return {
            updatedCount,
            renamedFiles,
            failedFiles,
            renamedActiveChat,
        };
    });
}

/**
 * Deletes a chat (and its cascaded state via ChatRepo) and removes it from the recent-chat index.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true }>}
 */
export async function deleteChat(owner, target, { syncGate = true } = {}) {
    const resolved = resolveChatTarget(owner, target);

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        const existing = await repo.exists(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
        if (!existing) {
            throw new ChatValidationError('chat_not_found', 400);
        }

        await repo.delete(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
        if (resolved.logicalFilePath) {
            await deleteRecentChatIndexEntry(owner, resolved.logicalFilePath);
        }
        return { ok: true };
    });
}

/**
 * Imports one or more character chats from external JSON or JSONL payloads.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ charDir?: string, avatarUrl?: string, characterName?: string, userName?: string, format: 'json' | 'jsonl', rawData: string | object, syncGate?: boolean }} options
 * @returns {Promise<{ fileNames: string[] }>}
 */
export async function importCharacterChats(
    owner,
    { charDir, avatarUrl = '', characterName, userName, format, rawData, syncGate = true } = {},
) {
    const handle = resolveHandle(owner);
    const resolvedCharDir = resolveCharDirectory(charDir, avatarUrl || null);
    if (owner?.directories?.chats && !isPathUnderParent(owner.directories.chats, path.join(owner.directories.chats, resolvedCharDir))) {
        throw new ChatValidationError('invalid_target', 400);
    }

    const safeCharacterName = sanitize(String(characterName || '')) || 'Character';
    const safeUserName = sanitize(String(userName || '')) || 'User';

    let parsedChats;
    if (format === 'json') {
        let jsonData = rawData;
        if (typeof rawData === 'string') {
            try {
                jsonData = JSON.parse(rawData);
            } catch {
                throw new ChatValidationError('invalid_json_format', 400);
            }
        }
        parsedChats = parseCharacterJsonImport(safeUserName, safeCharacterName, jsonData);
    } else if (format === 'jsonl') {
        parsedChats = [parseCharacterJsonlImport(safeUserName, safeCharacterName, rawData)];
    } else {
        throw new ChatValidationError('unsupported_import_format', 400);
    }

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        const fileNames = [];

        for (const { header, body } of parsedChats) {
            const baseName = `${safeCharacterName} - ${humanizedDateTime()} imported`;
            const finalBaseName = parsedChats.length > 1
                ? await resolveAvailableTargetName(repo, handle, resolvedCharDir, baseName, { isGroup: false })
                : baseName;
            const targetMeta = resolveChatTarget(owner, {
                isGroup: false,
                charDir: resolvedCharDir,
                avatarUrl,
                name: finalBaseName,
            });
            await repo.save(
                handle,
                resolvedCharDir,
                finalBaseName,
                header,
                body,
                null,
                targetMeta.repoOptions,
            );
            fileNames.push(`${finalBaseName}.jsonl`);
            await afterChatWrite(owner, targetMeta, { skipBackup: true });
        }

        return { fileNames };
    });
}

/**
 * Imports a group chat from JSONL text.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ rawData: string, syncGate?: boolean }} options
 * @returns {Promise<{ chatName: string }>}
 */
export async function importGroupChat(owner, { rawData, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    const { header, body } = parseGroupJsonlImport(rawData);

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        const chatName = humanizedDateTime();
        const targetMeta = resolveChatTarget(owner, {
            isGroup: true,
            groupId: chatName,
            parentGroupId: chatName,
        });
        await repo.save(handle, '', chatName, header, body, null, targetMeta.repoOptions);
        await afterChatWrite(owner, targetMeta, { skipBackup: true });
        return { chatName };
    });
}

async function scheduleChatStateBackup(owner, resolved, repo, contextLabel) {
    if (!owner?.directories?.backups || !resolved.backupName) {
        return;
    }
    try {
        const chatDoc = await repo.get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
        if (chatDoc) {
            scheduleChatBackup({
                handle: resolved.handle,
                backupName: resolved.backupName,
                backupDirectory: owner.directories.backups,
                header: chatDoc.header,
                body: chatDoc.body,
                integrity: chatDoc.integrity,
                contextLabel,
            });
        }
    } catch (backupErr) {
        console.error(`Chat backup after ${contextLabel} failed`, backupErr);
    }
}

/**
 * Applies RFC6902 patch operations to a namespaced chat state sidecar via ChatRepo.patchState.
 * Triggers a backup when the parent chat exists.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {{ namespace: string, operations: object[] | object, syncGate?: boolean }} options
 * @returns {Promise<{ applied: number, created: boolean }>}
 */
export async function patchChatState(
    owner,
    target,
    { namespace, operations, syncGate = true } = {},
) {
    const resolved = resolveChatTarget(owner, target);
    const safeNamespace = normalizeChatStateNamespace(namespace);
    if (!safeNamespace) {
        throw new ChatValidationError('invalid_namespace', 400);
    }

    const normalizedOperations = normalizeOperations(operations);
    if (normalizedOperations.length === 0) {
        throw new ChatValidationError('operations_required', 400);
    }

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        let patchResult;
        try {
            patchResult = await repo.patchState(
                resolved.handle,
                resolved.charDir,
                resolved.name,
                safeNamespace,
                (seed) => applyChatStatePatch(seed, normalizedOperations),
                resolved.repoOptions,
            );
        } catch (error) {
            const classified = classifyChatPatchError(error);
            if (classified) {
                throw classified;
            }
            throw error;
        }

        await scheduleChatStateBackup(owner, resolved, repo, 'state/patch');

        return {
            applied: patchResult.meta.applied,
            created: patchResult.created,
        };
    });
}

/**
 * Writes a full namespaced chat state document via ChatRepo.setState.
 * Triggers a backup when the parent chat exists.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {{ namespace: string, data: object, syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true }>}
 */
export async function setChatState(
    owner,
    target,
    { namespace, data, syncGate = true } = {},
) {
    const resolved = resolveChatTarget(owner, target);
    const safeNamespace = normalizeChatStateNamespace(namespace);
    if (!safeNamespace) {
        throw new ChatValidationError('invalid_namespace', 400);
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ChatValidationError('invalid_state', 400);
    }

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        await repo.setState(
            resolved.handle,
            resolved.charDir,
            resolved.name,
            safeNamespace,
            data,
            resolved.repoOptions,
        );
        await scheduleChatStateBackup(owner, resolved, repo, 'state/set');
        return { ok: true };
    });
}

/**
 * Deletes a namespaced state sidecar bound to a chat.
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} target
 * @param {string} namespace
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ deleted: true }>}
 */
export async function deleteChatState(owner, target, namespace, { syncGate = true } = {}) {
    const resolved = resolveChatTarget(owner, target);
    const safeNamespace = normalizeChatStateNamespace(namespace);
    if (!safeNamespace) {
        throw new ChatValidationError('invalid_namespace', 400);
    }

    return withOptionalSyncGate(owner, syncGate, async () => {
        await getChatRepo().deleteState(
            resolved.handle,
            resolved.charDir,
            resolved.name,
            safeNamespace,
            resolved.repoOptions,
        );
        return { deleted: true };
    });
}

const TRANSIENT_MEDIA_DIRNAME = '_sandbox_tmp';

function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJsonRecord(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function encodeJsonPointerSegment(segment) {
    return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

function normalizeOptionalLorebookName(deleteLorebook) {
    if (deleteLorebook === undefined || deleteLorebook === null) {
        return '';
    }
    if (typeof deleteLorebook !== 'string') {
        throw new ChatValidationError('invalid_lorebook', 400);
    }
    return deleteLorebook.trim();
}

function normalizeRequestedLorebooks(deleteLorebook, deleteLorebooks) {
    const requested = [];
    const seen = new Set();
    const pushName = (raw) => {
        const trimmed = normalizeOptionalLorebookName(raw);
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            requested.push(trimmed);
        }
    };

    pushName(deleteLorebook);
    if (deleteLorebooks !== undefined && deleteLorebooks !== null) {
        if (!Array.isArray(deleteLorebooks)) {
            throw new ChatValidationError('invalid_lorebook', 400);
        }
        for (const item of deleteLorebooks) {
            if (typeof item !== 'string') {
                throw new ChatValidationError('invalid_lorebook', 400);
            }
            pushName(item);
        }
    }
    return requested;
}

async function normalizeValidatedChatMediaPaths(owner, mediaPaths) {
    if (mediaPaths === undefined || mediaPaths === null) {
        return [];
    }
    if (!Array.isArray(mediaPaths)) {
        throw new ChatValidationError('invalid_media_paths', 400);
    }
    if (mediaPaths.length === 0) {
        return [];
    }

    const userRoot = owner?.directories?.root;
    const rawUserImagesDir = owner?.directories?.userImages;
    if (typeof userRoot !== 'string' || !userRoot.trim() || typeof rawUserImagesDir !== 'string' || !rawUserImagesDir.trim()) {
        throw new ChatValidationError('invalid_media_path', 400);
    }

    const resolvedRoot = path.resolve(userRoot);
    const userImagesDir = path.resolve(rawUserImagesDir);
    const transientDir = path.join(userImagesDir, TRANSIENT_MEDIA_DIRNAME);

    const seenDisk = new Set();
    const validated = [];

    for (const rawPath of mediaPaths) {
        if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0') || !rawPath.startsWith('/')) {
            throw new ChatValidationError('invalid_media_path', 400);
        }
        const diskPath = path.resolve(resolvedRoot, `.${path.posix.normalize(rawPath)}`);
        if (
            diskPath === userImagesDir
            || !isPathUnderParent(userImagesDir, diskPath)
            || isPathUnderParent(transientDir, diskPath)
        ) {
            throw new ChatValidationError('invalid_media_path', 400);
        }

        if (seenDisk.has(diskPath)) {
            continue;
        }
        seenDisk.add(diskPath);

        let stat;
        try {
            stat = await fsPromises.lstat(diskPath);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                continue;
            }
            throw err;
        }
        if (stat.isSymbolicLink() || !stat.isFile()) {
            throw new ChatValidationError('invalid_media_path', 400);
        }

        const realTarget = await fsPromises.realpath(diskPath);
        const allowedBaseReal = await fsPromises.realpath(userImagesDir);
        if (!isPathUnderParent(allowedBaseReal, realTarget)) {
            throw new ChatValidationError('invalid_media_path', 400);
        }

        validated.push({
            clientPath: clientRelativePath(resolvedRoot, diskPath),
            diskPath,
        });
    }

    return validated;
}

async function collectWorldSettingsCleanupPlan({
    liveSettings,
    deletedWorldIdentityKey = null,
    deletedWorldIdentityKeys = null,
    resolveName,
}) {
    const keySet = deletedWorldIdentityKeys instanceof Set
        ? deletedWorldIdentityKeys
        : (deletedWorldIdentityKey != null ? new Set([deletedWorldIdentityKey]) : new Set());
    if (!isPlainRecord(liveSettings) || keySet.size === 0) {
        return { operations: [], rollbackRules: [] };
    }

    const operations = [];
    const rollbackRules = [];

    const isDeletedWorldRef = async (candidate) => {
        if (typeof candidate !== 'string' || !candidate.trim()) {
            return false;
        }
        const candidateKey = await resolveWorldIdentityKey(resolveName, candidate);
        return candidateKey !== null && keySet.has(candidateKey);
    };

    const worldContainers = [];
    if (isPlainRecord(liveSettings.world_info_settings?.world_info)) {
        worldContainers.push({
            basePath: '/world_info_settings/world_info',
            container: liveSettings.world_info_settings.world_info,
        });
    }
    if (isPlainRecord(liveSettings.world_info)) {
        worldContainers.push({
            basePath: '/world_info',
            container: liveSettings.world_info,
        });
    }

    for (const { basePath, container } of worldContainers) {
        if (Array.isArray(container.charLore)) {
            const charLoreOps = [];
            const charLoreRollback = [];
            for (let idx = 0; idx < container.charLore.length; idx++) {
                const entry = container.charLore[idx];
                if (!isPlainRecord(entry) || !Array.isArray(entry.extraBooks)) {
                    continue;
                }
                const kept = [];
                const removed = [];
                for (const book of entry.extraBooks) {
                    if (await isDeletedWorldRef(book)) {
                        removed.push(book);
                    } else {
                        kept.push(book);
                    }
                }
                if (removed.length > 0) {
                    if (kept.length === 0) {
                        charLoreOps.push({ op: 'remove', path: `${basePath}/charLore/${idx}` });
                        charLoreRollback.push({
                            type: 'array_item',
                            path: `${basePath}/charLore`,
                            index: idx,
                            matchBy: 'name',
                            mergeArrayField: 'extraBooks',
                            value: cloneJsonRecord(entry),
                        });
                    } else {
                        charLoreOps.push({
                            op: 'replace',
                            path: `${basePath}/charLore/${idx}/extraBooks`,
                            value: cloneJsonRecord(kept),
                        });
                        charLoreRollback.push({
                            type: 'array_item',
                            path: `${basePath}/charLore`,
                            index: idx,
                            matchBy: 'name',
                            mergeArrayField: 'extraBooks',
                            mergeValue: cloneJsonRecord(removed),
                            value: { name: entry.name, extraBooks: cloneJsonRecord(removed) },
                        });
                    }
                }
            }
            for (let i = charLoreOps.length - 1; i >= 0; i--) {
                operations.push(charLoreOps[i]);
            }
            rollbackRules.push(...charLoreRollback);
        }

        for (const arrayField of ['globalSelect', 'pinnedWorlds']) {
            const list = container[arrayField];
            if (!Array.isArray(list)) {
                continue;
            }
            const matches = [];
            for (let idx = 0; idx < list.length; idx++) {
                if (await isDeletedWorldRef(list[idx])) {
                    matches.push({ idx, value: list[idx] });
                }
            }
            for (let i = matches.length - 1; i >= 0; i--) {
                operations.push({ op: 'remove', path: `${basePath}/${arrayField}/${matches[i].idx}` });
            }
            for (const match of matches) {
                rollbackRules.push({
                    type: 'array_item',
                    path: `${basePath}/${arrayField}`,
                    index: match.idx,
                    value: cloneJsonRecord(match.value),
                });
            }
        }
    }

    if (isPlainRecord(liveSettings.power_user)) {
        const globalPersonaLore = liveSettings.power_user.persona_description_lorebook;
        if (typeof globalPersonaLore === 'string' && await isDeletedWorldRef(globalPersonaLore)) {
            operations.push({ op: 'replace', path: '/power_user/persona_description_lorebook', value: '' });
            rollbackRules.push({
                type: 'conditional_scalar',
                path: '/power_user/persona_description_lorebook',
                value: globalPersonaLore,
                whenAbsentOrEmpty: true,
            });
        }
        const personaDescriptions = liveSettings.power_user.persona_descriptions;
        if (isPlainRecord(personaDescriptions)) {
            for (const [personaKey, descriptor] of Object.entries(personaDescriptions)) {
                if (isPlainRecord(descriptor) && typeof descriptor.lorebook === 'string' && await isDeletedWorldRef(descriptor.lorebook)) {
                    const pointer = `/power_user/persona_descriptions/${encodeJsonPointerSegment(personaKey)}/lorebook`;
                    operations.push({ op: 'replace', path: pointer, value: '' });
                    rollbackRules.push({
                        type: 'conditional_scalar',
                        path: pointer,
                        value: descriptor.lorebook,
                        whenAbsentOrEmpty: true,
                        onlyIfParentExists: true,
                    });
                }
            }
        }
    }

    return { operations, rollbackRules };
}

async function captureChatAndStates(chatRepo, handle, charDir, chatName, repoOptions) {
    const record = await chatRepo.get(handle, charDir, chatName, repoOptions);
    if (!record) {
        return null;
    }
    const namespaces = await chatRepo.listStateNamespaces(handle, charDir, chatName, repoOptions);
    const states = {};
    if (namespaces.length > 0) {
        const batch = await chatRepo.getStateBatch(handle, charDir, chatName, namespaces, repoOptions);
        for (const [ns, doc] of Object.entries(batch || {})) {
            if (doc !== null && doc !== undefined) {
                states[ns] = cloneJsonRecord(doc);
            }
        }
    }
    return { record: cloneJsonRecord(record), states };
}

async function selectNewestRemainingSoloChat(chatRepo, handle, charDir, excludeName) {
    const entries = (await chatRepo.listForCharacter(handle, charDir))
        .filter((entry) => entry?.key?.name && entry.key.name !== excludeName);
    if (entries.length === 0) {
        return null;
    }
    const summaries = [];
    for (const entry of entries) {
        const info = await chatRepo.getInfo(handle, charDir, entry.key.name, { isGroup: false });
        if (!info) {
            continue;
        }
        const lastMes = info.lastMessage?.send_date || new Date(info.updatedAt).toISOString();
        summaries.push({
            name: entry.key.name,
            sortTime: normalizeRecentChatSortTime(lastMes, info.updatedAt),
        });
    }
    if (summaries.length === 0) {
        return entries[0].key.name;
    }
    summaries.sort((a, b) => b.sortTime - a.sortTime);
    return summaries[0].name;
}

function buildChatInfoItem(chatId, info) {
    const lastMessage = info.lastMessage;
    const last_mes = lastMessage?.send_date || new Date(info.updatedAt).toISOString();
    return {
        file_id: chatId,
        file_name: `${chatId}.jsonl`,
        file_size: formatBytes(info.byteSize),
        chat_items: info.messageCount,
        mes: lastMessage?.mes || '[The chat is empty]',
        last_mes,
        sort_time: normalizeRecentChatSortTime(last_mes, info.updatedAt),
    };
}

/**
 * Atomically deletes a solo or group chat along with its state sidecars, selected media
 * files, and optional bound lorebook (cleaning SettingsRepo references), updating the
 * character PNG `chat` pointer or `GroupRepo` membership/active chat and staging a
 * recoverable short-term trash entry when `undoable` is not `false`.
 *
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} options
 * @param {boolean} [options.isGroup=false]
 * @param {string} [options.avatarUrl='']
 * @param {string} [options.charDir='']
 * @param {string} [options.groupId='']
 * @param {string} options.chatFile
 * @param {string[]} [options.mediaPaths=[]]
 * @param {string} [options.deleteLorebook='']
 * @param {string[]} [options.deleteLorebooks=[]]
 * @param {boolean} [options.selectFallbackChat=false]
 * @param {boolean} [options.undoable=true]
 * @param {boolean} [options.syncGate=true]
 * @returns {Promise<{
 *   ok: true,
 *   undoToken: string | null,
 *   expiresAt: number | null,
 *   deletedChat: string,
 *   nextChatFile: string | null,
 *   updatedGroup: object | null,
 *   deletedMediaPaths: string[],
 *   deletedLorebook: string | null,
 *   deletedLorebooks: string[],
 *   settingsDelta: { operations: object[] },
 * }>}
 */
export async function deleteChatAtomic(
    owner,
    {
        isGroup = false,
        avatarUrl = '',
        charDir = '',
        groupId = '',
        chatFile,
        mediaPaths = [],
        deleteLorebook = '',
        deleteLorebooks = [],
        selectFallbackChat = false,
        undoable = true,
        syncGate = true,
    } = {},
) {
    const handle = resolveHandle(owner);
    const groupMode = Boolean(isGroup);
    const safeGroupId = groupMode ? String(groupId ?? '').trim() : '';
    if (groupMode && (!safeGroupId || hasUnsafePathToken(safeGroupId))) {
        throw new ChatValidationError('invalid_target', 400);
    }

    const rawChatBase = stripJsonlExt(String(chatFile ?? '').trim());
    const safeChatName = sanitize(rawChatBase);
    if (!rawChatBase || !safeChatName || hasUnsafePathToken(safeChatName) || safeChatName !== rawChatBase) {
        throw new ChatValidationError('invalid_target', 400);
    }

    const resolved = resolveChatTarget(
        owner,
        groupMode
            ? { isGroup: true, groupId: safeChatName, parentGroupId: safeGroupId }
            : { isGroup: false, avatarUrl, charDir, fileName: safeChatName },
    );

    let resolvedAvatarUrl = '';
    let avatarPath = '';
    if (!groupMode) {
        resolvedAvatarUrl = resolveIndexAvatar(resolved.charDir, avatarUrl);
        if (typeof owner?.directories?.characters === 'string' && owner.directories.characters) {
            try {
                avatarPath = resolveCharacterCardPath(owner, resolvedAvatarUrl);
            } catch (err) {
                if (err instanceof CharacterValidationError) {
                    throw new ChatValidationError('invalid_target', 400);
                }
                throw err;
            }
        }
    }

    const requestedLorebooks = normalizeRequestedLorebooks(deleteLorebook, deleteLorebooks);
    const validatedMedia = await normalizeValidatedChatMediaPaths(owner, mediaPaths);
    assertWritable();

    const engine = getStorageEngine();
    const lockFilePaths = (!groupMode && avatarPath && selectFallbackChat) ? [avatarPath] : [];

    return withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(engine, handle, () => {
            const runWithCharLocks = (fn) => (
                lockFilePaths.length > 0 ? withCharacterFileLocks(lockFilePaths, fn) : fn()
            );

            return runWithCharLocks(() =>
                withCompositeWorldMutation(engine, handle, requestedLorebooks, async ({ resolveName }) => {
                    const chatRepo = getChatRepo();
                    const groupRepo = getGroupRepo();
                    const worldRepo = getWorldInfoRepo();
                    const settingsRepo = getSettingsRepo();

                    const liveGroup = groupMode ? await groupRepo.get(handle, safeGroupId) : null;
                    if (groupMode && !liveGroup) {
                        throw new ChatValidationError('group_not_found', 404);
                    }

                    const captured = await captureChatAndStates(
                        chatRepo,
                        handle,
                        resolved.charDir,
                        resolved.name,
                        resolved.repoOptions,
                    );

                    const prevGroupChats = groupMode && Array.isArray(liveGroup.chats)
                        ? liveGroup.chats.map(String)
                        : [];
                    const prevGroupChatId = groupMode ? String(liveGroup.chat_id ?? '') : '';
                    const inGroupChats = groupMode && (
                        prevGroupChats.includes(resolved.name) || prevGroupChatId === resolved.name
                    );

                    if (!captured && !inGroupChats) {
                        throw new ChatValidationError('chat_not_found', 404);
                    }

                    const resolvedLorebooks = [];
                    const seenCanonicalWorlds = new Set();
                    for (const requestedWorld of requestedLorebooks) {
                        const canonical = await resolveName(requestedWorld);
                        if (!canonical || seenCanonicalWorlds.has(canonical)) {
                            continue;
                        }
                        seenCanonicalWorlds.add(canonical);
                        const doc = await worldRepo.get(handle, canonical);
                        if (doc) {
                            const identityKey = await resolveWorldIdentityKey(resolveName, canonical);
                            resolvedLorebooks.push({
                                canonicalName: canonical,
                                doc: cloneJsonRecord(doc),
                                identityKey,
                            });
                        }
                    }

                    const repoRecords = [];
                    if (captured) {
                        repoRecords.push({
                            kind: groupMode ? 'group_chat' : 'chat',
                            ...(groupMode ? { groupId: resolved.name } : { charDir: resolved.charDir }),
                            name: resolved.name,
                            record: captured.record,
                            states: captured.states,
                        });
                    }
                    for (const resolvedLorebook of resolvedLorebooks) {
                        repoRecords.push({
                            kind: 'world_info',
                            name: resolvedLorebook.canonicalName,
                            doc: resolvedLorebook.doc,
                        });
                    }

                    let nextChatFile = null;
                    let nextGroup = null;
                    let prevGroupSnapshot = null;
                    const groupMemberRollback = [];
                    let characterPointerPlan = null;
                    const characterPointerRollback = [];

                    if (groupMode) {
                        prevGroupSnapshot = cloneJsonRecord(liveGroup);
                        const wasInChats = prevGroupChats.includes(resolved.name);
                        const nextChats = prevGroupChats.filter((id) => id !== resolved.name);
                        const wasActiveChat = prevGroupChatId === resolved.name;
                        const needsFallback = wasActiveChat || (!prevGroupChatId && Boolean(selectFallbackChat));
                        let nextGroupChatId = prevGroupChatId;
                        if (needsFallback) {
                            const fallback = nextChats.length > 0 ? nextChats[nextChats.length - 1] : null;
                            nextGroupChatId = fallback ?? '';
                            nextChatFile = fallback;
                        }
                        nextGroup = {
                            ...prevGroupSnapshot,
                            chats: nextChats,
                            chat_id: nextGroupChatId,
                        };
                        if (wasInChats || wasActiveChat) {
                            groupMemberRollback.push({
                                groupId: safeGroupId,
                                ...(wasInChats ? { chats: [resolved.name] } : {}),
                                ...(wasActiveChat ? { chat_id: prevGroupChatId, replacedChatId: nextGroupChatId } : {}),
                            });
                        }
                    } else if (selectFallbackChat && avatarPath) {
                        const cardPtr = await readCharacterChatPointer(owner, resolvedAvatarUrl);
                        if (cardPtr.exists && cardPtr.parsed) {
                            const previousChat = cardPtr.chat;
                            const previousChatBase = stripJsonlExt(previousChat);
                            const existingTargetStillValid = Boolean(
                                previousChatBase
                                && previousChatBase !== resolved.name
                                && await chatRepo.exists(handle, resolved.charDir, previousChatBase, { isGroup: false }),
                            );
                            if (!existingTargetStillValid) {
                                const fallback = await selectNewestRemainingSoloChat(
                                    chatRepo,
                                    handle,
                                    resolved.charDir,
                                    resolved.name,
                                );
                                nextChatFile = fallback;
                                const nextPointerValue = fallback ?? '';
                                if (previousChat !== nextPointerValue) {
                                    characterPointerPlan = {
                                        avatarUrl: resolvedAvatarUrl,
                                        previousChat,
                                        nextChat: nextPointerValue,
                                    };
                                    characterPointerRollback.push({
                                        avatarUrl: resolvedAvatarUrl,
                                        previousChat,
                                        replacedChat: nextPointerValue,
                                    });
                                }
                            }
                        }
                    }

                    const liveSettings = (await settingsRepo.get(handle)) ?? null;
                    const deletedWorldIdentityKeys = new Set(
                        resolvedLorebooks.map((lb) => lb.identityKey).filter((k) => k != null),
                    );
                    const { operations: settingsOps, rollbackRules: settingsRollback } = deletedWorldIdentityKeys.size > 0
                        ? await collectWorldSettingsCleanupPlan({
                            liveSettings,
                            deletedWorldIdentityKeys,
                            resolveName,
                        })
                        : { operations: [], rollbackRules: [] };

                    const fsMoves = validatedMedia.map((item) => ({ from: item.diskPath, kind: 'media' }));

                    let staged = null;
                    if (undoable !== false) {
                        staged = await stageTrashEntry(owner, {
                            kind: groupMode ? 'group_chat' : 'chat',
                            fsMoves,
                            repoRecords,
                            groupMemberRollback,
                            characterPointerRollback,
                            settingsRollback,
                            summary: groupMode
                                ? { groupId: safeGroupId, chatId: resolved.name }
                                : { avatarUrl: resolvedAvatarUrl, charDir: resolved.charDir, chatFile: resolved.name },
                        });
                    }

                    const rollbacks = [];
                    try {
                        if (captured) {
                            await chatRepo.delete(handle, resolved.charDir, resolved.name, resolved.repoOptions);
                            rollbacks.push(async () => {
                                await chatRepo.saveRaw(handle, resolved.charDir, resolved.name, captured.record, resolved.repoOptions);
                                for (const [ns, stateDoc] of Object.entries(captured.states)) {
                                    await chatRepo.setState(handle, resolved.charDir, resolved.name, ns, stateDoc, resolved.repoOptions);
                                }
                            });
                        }

                        if (groupMode && !_.isEqual(prevGroupSnapshot, nextGroup)) {
                            await groupRepo.save(handle, safeGroupId, nextGroup);
                            rollbacks.push(() => groupRepo.save(handle, safeGroupId, prevGroupSnapshot));
                        }

                        if (characterPointerPlan) {
                            await writeCharacterChatPointer(owner, characterPointerPlan.avatarUrl, characterPointerPlan.nextChat);
                            rollbacks.push(() => writeCharacterChatPointer(owner, characterPointerPlan.avatarUrl, characterPointerPlan.previousChat));
                        }

                        if (settingsOps.length > 0) {
                            const prevSettingsSnapshot = cloneJsonRecord(liveSettings);
                            await settingsRepo.patch(handle, settingsOps);
                            rollbacks.push(() => settingsRepo.save(handle, prevSettingsSnapshot));
                        }

                        for (const resolvedLorebook of resolvedLorebooks) {
                            await worldRepo.delete(handle, resolvedLorebook.canonicalName);
                            rollbacks.push(() => worldRepo.save(handle, resolvedLorebook.canonicalName, resolvedLorebook.doc));
                        }

                        if (undoable === false) {
                            for (const move of fsMoves) {
                                await fsPromises.rm(move.from, { recursive: true, force: true });
                            }
                        }
                    } catch (err) {
                        for (let i = rollbacks.length - 1; i >= 0; i--) {
                            try {
                                await rollbacks[i]();
                            } catch (rollbackErr) {
                                console.error('[chats] failed to roll back atomic chat deletion step:', rollbackErr);
                            }
                        }
                        if (staged) {
                            await rollbackStagedTrashEntry(owner, staged);
                        }
                        throw err;
                    }

                    if (resolved.logicalFilePath) {
                        await deleteRecentChatIndexEntry(owner, resolved.logicalFilePath);
                    } else {
                        await invalidateRecentChatIndex(owner);
                    }

                    return {
                        ok: true,
                        undoToken: staged?.tokenId ?? null,
                        expiresAt: staged?.expiresAt ?? null,
                        deletedChat: resolved.name,
                        nextChatFile,
                        updatedGroup: groupMode ? nextGroup : null,
                        deletedMediaPaths: validatedMedia.map((m) => m.clientPath),
                        deletedLorebook: resolvedLorebooks[0]?.canonicalName ?? null,
                        deletedLorebooks: resolvedLorebooks.map((lb) => lb.canonicalName),
                        settingsDelta: { operations: settingsOps },
                    };
                }),
            );
        }),
    );
}

/**
 * Atomically deletes a group, all of its member chats and chat state sidecars,
 * and its `tag_map` / `active_group` settings references, staging a short-term
 * trash entry for undo when `undoable` is not `false`.
 *
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ groupId: string, undoable?: boolean, syncGate?: boolean }} options
 * @returns {Promise<{
 *   ok: true,
 *   undoToken: string | null,
 *   expiresAt: number | null,
 *   deletedGroupId: string,
 *   deletedChats: string[],
 *   settingsDelta: { operations: object[] },
 * }>}
 */
export async function deleteGroupAtomic(
    owner,
    { groupId, undoable = true, syncGate = true } = {},
) {
    const handle = resolveHandle(owner);
    const safeGroupId = String(groupId ?? '').trim();
    if (!safeGroupId || hasUnsafePathToken(safeGroupId)) {
        throw new ChatValidationError('invalid_target', 400);
    }
    assertWritable();

    const engine = getStorageEngine();
    return withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(engine, handle, () =>
            withCompositeWorldMutation(engine, handle, [], async () => {
                const groupRepo = getGroupRepo();
                const chatRepo = getChatRepo();
                const settingsRepo = getSettingsRepo();

                const groupDoc = await groupRepo.get(handle, safeGroupId);
                if (!groupDoc) {
                    throw new ChatValidationError('group_not_found', 404);
                }

                const rawChatIds = Array.isArray(groupDoc.chats) ? groupDoc.chats : [];
                const uniqueChatIds = [...new Set(
                    rawChatIds.map((id) => stripJsonlExt(String(id ?? '').trim())).filter((id) => id && !hasUnsafePathToken(id)),
                )];

                const capturedChats = [];
                const repoRecords = [];
                for (const chatId of uniqueChatIds) {
                    const captured = await captureChatAndStates(chatRepo, handle, '', chatId, {
                        isGroup: true,
                        groupId: chatId,
                    });
                    if (!captured) {
                        continue;
                    }
                    capturedChats.push({ chatId, ...captured });
                    repoRecords.push({
                        kind: 'group_chat',
                        groupId: chatId,
                        name: chatId,
                        record: captured.record,
                        states: captured.states,
                    });
                }

                repoRecords.push({
                    kind: 'group',
                    id: safeGroupId,
                    doc: cloneJsonRecord(groupDoc),
                });

                const liveSettings = (await settingsRepo.get(handle)) ?? null;
                const settingsOps = [];
                const settingsRollback = [];
                if (isPlainRecord(liveSettings?.tag_map) && Object.prototype.hasOwnProperty.call(liveSettings.tag_map, safeGroupId)) {
                    settingsOps.push({ op: 'remove', path: `/tag_map/${encodeJsonPointerSegment(safeGroupId)}` });
                    settingsRollback.push({
                        type: 'map_entry',
                        path: '/tag_map',
                        key: safeGroupId,
                        value: cloneJsonRecord(liveSettings.tag_map[safeGroupId]),
                    });
                }
                if (liveSettings?.active_group === safeGroupId) {
                    settingsOps.push({ op: 'remove', path: '/active_group' });
                    settingsRollback.push({
                        type: 'conditional_scalar',
                        path: '/active_group',
                        value: safeGroupId,
                        whenAbsentOrEmpty: true,
                    });
                }

                let staged = null;
                if (undoable !== false) {
                    staged = await stageTrashEntry(owner, {
                        kind: 'group',
                        fsMoves: [],
                        repoRecords,
                        settingsRollback,
                        summary: { groupId: safeGroupId, name: String(groupDoc.name ?? safeGroupId) },
                    });
                }

                const rollbacks = [];
                try {
                    const deleteRes = await groupRepo.delete(handle, safeGroupId);
                    if (deleteRes.deleted || capturedChats.length > 0) {
                        rollbacks.push(async () => {
                            await groupRepo.save(handle, safeGroupId, cloneJsonRecord(groupDoc));
                            for (const chatEntry of capturedChats) {
                                await chatRepo.saveRaw(handle, '', chatEntry.chatId, chatEntry.record, {
                                    isGroup: true,
                                    groupId: chatEntry.chatId,
                                });
                                for (const [ns, stateDoc] of Object.entries(chatEntry.states)) {
                                    await chatRepo.setState(handle, '', chatEntry.chatId, ns, stateDoc, {
                                        isGroup: true,
                                        groupId: chatEntry.chatId,
                                    });
                                }
                            }
                        });
                    }

                    if (settingsOps.length > 0) {
                        const prevSettingsSnapshot = cloneJsonRecord(liveSettings);
                        await settingsRepo.patch(handle, settingsOps);
                        rollbacks.push(() => settingsRepo.save(handle, prevSettingsSnapshot));
                    }
                } catch (err) {
                    for (let i = rollbacks.length - 1; i >= 0; i--) {
                        try {
                            await rollbacks[i]();
                        } catch (rollbackErr) {
                            console.error('[chats] failed to roll back atomic group deletion step:', rollbackErr);
                        }
                    }
                    if (staged) {
                        await rollbackStagedTrashEntry(owner, staged);
                    }
                    throw err;
                }

                if (uniqueChatIds.length > 0) {
                    await invalidateRecentChatIndex(owner);
                }

                return {
                    ok: true,
                    undoToken: staged?.tokenId ?? null,
                    expiresAt: staged?.expiresAt ?? null,
                    deletedGroupId: safeGroupId,
                    deletedChats: rawChatIds.map(String),
                    settingsDelta: { operations: settingsOps },
                };
            }),
        ),
    );
}

/**
 * Atomically renames a solo or group chat along with its state sidecars and updates
 * the character PNG `chat` pointer or `GroupRepo.chats` / `GroupRepo.chat_id`.
 *
 * @param {{ handle: string, directories?: object }} owner
 * @param {{
 *   isGroup?: boolean,
 *   avatarUrl?: string,
 *   charDir?: string,
 *   groupId?: string,
 *   oldFileName: string,
 *   newFileName: string,
 *   syncGate?: boolean,
 * }} options
 * @returns {Promise<{
 *   ok: true,
 *   sanitizedFileName: string,
 *   oldFileName: string,
 *   newFileName: string,
 *   updatedGroup: object | null,
 *   updatedCharacterChat: string | null,
 * }>}
 */
export async function renameChatAtomic(
    owner,
    {
        isGroup = false,
        avatarUrl = '',
        charDir = '',
        groupId = '',
        oldFileName,
        newFileName,
        syncGate = true,
    } = {},
) {
    const handle = resolveHandle(owner);
    const directories = owner?.directories || {};
    const groupMode = Boolean(isGroup);
    const safeGroupId = groupMode ? String(groupId ?? '').trim() : '';
    if (groupMode && (!safeGroupId || hasUnsafePathToken(safeGroupId))) {
        throw new ChatValidationError('invalid_target', 400);
    }

    const resolvedCharDir = groupMode ? '' : resolveCharDirectory(charDir, avatarUrl);
    const oldBase = stripJsonlExt(String(oldFileName ?? '').trim());
    const newBase = stripJsonlExt(String(newFileName ?? '').trim());
    if (!oldBase || !newBase) {
        throw new ChatValidationError('invalid_name', 400);
    }

    const oldName = sanitize(oldBase);
    const newName = sanitize(newBase);
    if (!oldName || !newName || hasUnsafePathToken(oldName) || hasUnsafePathToken(newName)) {
        throw new ChatValidationError('invalid_name', 400);
    }

    const folderPath = groupMode
        ? String(directories.groupChats || '')
        : (directories.chats ? path.join(directories.chats, resolvedCharDir) : '');
    if (!groupMode && directories.chats && !isPathUnderParent(directories.chats, folderPath)) {
        throw new ChatValidationError('invalid_request', 400);
    }

    let resolvedAvatarUrl = '';
    let avatarPath = '';
    if (!groupMode) {
        resolvedAvatarUrl = resolveIndexAvatar(resolvedCharDir, avatarUrl);
        if (typeof directories.characters === 'string' && directories.characters) {
            try {
                avatarPath = resolveCharacterCardPath(owner, resolvedAvatarUrl);
            } catch (err) {
                if (err instanceof CharacterValidationError) {
                    throw new ChatValidationError('invalid_target', 400);
                }
                throw err;
            }
        }
    }

    assertWritable();

    const oldLogicalPath = folderPath ? path.join(folderPath, `${oldName}.jsonl`) : '';
    const newLogicalPath = folderPath ? path.join(folderPath, `${newName}.jsonl`) : '';
    const engine = getStorageEngine();
    const lockFilePaths = (!groupMode && avatarPath) ? [avatarPath] : [];

    return withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(engine, handle, () => {
            const runWithCharLocks = (fn) => (
                lockFilePaths.length > 0 ? withCharacterFileLocks(lockFilePaths, fn) : fn()
            );

            return runWithCharLocks(() =>
                withCompositeWorldMutation(engine, handle, [], async () => {
                    const chatRepo = getChatRepo();
                    const groupRepo = getGroupRepo();

                    const oldRepoOpts = groupMode ? { isGroup: true, groupId: oldName } : { isGroup: false };
                    const newRepoOpts = groupMode ? { isGroup: true, groupId: newName } : { isGroup: false };

                    const existing = await chatRepo.exists(handle, resolvedCharDir, oldName, oldRepoOpts);
                    if (!existing) {
                        throw new ChatValidationError('chat_not_found', 404);
                    }

                    if (oldName === newName) {
                        throw new ChatValidationError('target_name_exists', 409);
                    }

                    const collision = await chatRepo.exists(handle, resolvedCharDir, newName, newRepoOpts);
                    if (collision) {
                        throw new ChatValidationError('target_name_exists', 409);
                    }

                    let liveGroup = null;
                    if (groupMode) {
                        liveGroup = await groupRepo.get(handle, safeGroupId);
                        if (!liveGroup) {
                            throw new ChatValidationError('group_not_found', 404);
                        }
                        const liveChats = Array.isArray(liveGroup.chats) ? liveGroup.chats.map(String) : [];
                        if (liveChats.includes(newName)) {
                            throw new ChatValidationError('target_name_exists', 409);
                        }
                    }

                    const previousRecentEntry = oldLogicalPath
                        ? await getReadyRecentChatIndexEntry(owner, oldLogicalPath)
                        : null;

                    try {
                        await chatRepo.rename(handle, resolvedCharDir, oldName, newName, oldRepoOpts);
                    } catch (err) {
                        if (err instanceof ConflictError) {
                            throw new ChatValidationError('target_name_exists', 409);
                        }
                        throw err;
                    }

                    let updatedGroup = null;
                    let updatedCharacterChat = null;

                    if (groupMode) {
                        const prevChats = Array.isArray(liveGroup.chats) ? liveGroup.chats.map(String) : [];
                        const nextChats = [];
                        const seen = new Set();
                        let replaced = false;
                        for (const id of prevChats) {
                            const mapped = id === oldName ? newName : id;
                            if (id === oldName) {
                                replaced = true;
                            }
                            if (!seen.has(mapped)) {
                                seen.add(mapped);
                                nextChats.push(mapped);
                            }
                        }
                        if (!replaced && !seen.has(newName)) {
                            nextChats.push(newName);
                        }
                        const nextChatId = String(liveGroup.chat_id || '') === oldName ? newName : liveGroup.chat_id;
                        updatedGroup = {
                            ...cloneJsonRecord(liveGroup),
                            chats: nextChats,
                            chat_id: nextChatId,
                        };
                        try {
                            await groupRepo.save(handle, safeGroupId, updatedGroup);
                        } catch (err) {
                            await chatRepo.rename(handle, '', newName, oldName, newRepoOpts).catch((rbErr) => {
                                console.error('[chats] failed to roll back group chat rename:', rbErr);
                            });
                            throw err;
                        }
                    } else if (avatarPath) {
                        const cardPtr = await readCharacterChatPointer(owner, resolvedAvatarUrl);
                        if (cardPtr.exists && stripJsonlExt(cardPtr.chat) === oldName) {
                            try {
                                await writeCharacterChatPointer(owner, resolvedAvatarUrl, newName);
                                updatedCharacterChat = newName;
                            } catch (err) {
                                await chatRepo.rename(handle, resolvedCharDir, newName, oldName, newRepoOpts).catch((rbErr) => {
                                    console.error('[chats] failed to roll back solo chat rename:', rbErr);
                                });
                                throw err;
                            }
                        }
                    }

                    if (oldLogicalPath) {
                        await deleteRecentChatIndexEntry(owner, oldLogicalPath);
                    }
                    if (newLogicalPath) {
                        const avatarOverride = groupMode ? '' : resolveIndexAvatar(resolvedCharDir, avatarUrl);
                        const groupOverride = groupMode ? String(previousRecentEntry?.group || safeGroupId) : '';
                        await refreshRecentChatIndexEntry(owner, newLogicalPath, {
                            avatar: avatarOverride,
                            group: groupOverride,
                        });
                    }

                    return {
                        ok: true,
                        sanitizedFileName: newName,
                        oldFileName: oldName,
                        newFileName: newName,
                        updatedGroup,
                        updatedCharacterChat,
                    };
                }),
            );
        }),
    );
}

/**
 * Returns lightweight summary metadata for every existing chat listed in `group.chats`
 * in a single server-side call.
 *
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ groupId: string }} options
 * @returns {Promise<Array<import('./transforms.js').ChatInfo>>}
 */
export async function listGroupChats(owner, { groupId } = {}) {
    const handle = resolveHandle(owner);
    const safeGroupId = String(groupId ?? '').trim();
    if (!safeGroupId || hasUnsafePathToken(safeGroupId)) {
        throw new ChatValidationError('invalid_target', 400);
    }

    const group = await getGroupRepo().get(handle, safeGroupId);
    if (!group) {
        throw new ChatValidationError('group_not_found', 404);
    }

    const rawChatIds = Array.isArray(group.chats) ? group.chats : [];
    const seen = new Set();
    const chatRepo = getChatRepo();
    const summaries = [];

    for (const rawId of rawChatIds) {
        const chatId = stripJsonlExt(String(rawId ?? '').trim());
        if (!chatId || hasUnsafePathToken(chatId) || seen.has(chatId)) {
            continue;
        }
        seen.add(chatId);
        const info = await chatRepo.getInfo(handle, '', chatId, { isGroup: true, groupId: chatId });
        if (!info) {
            continue;
        }
        summaries.push(buildChatInfoItem(chatId, info));
    }

    return summaries;
}
