import path from 'node:path';

import sanitize from 'sanitize-filename';
import _ from 'lodash';

import { getChatRepo, getGroupRepo } from '../storage/index.js';
import { ConflictError } from '../storage/errors.js';
import { stripJsonlExt } from '../storage/name-validation.js';
import { withOptionalSyncGate } from '../trash/service.js';
import { isPathUnderParent } from '../util.js';
import { scheduleChatBackup } from './backups.js';
import { ChatIntegrityConflictError, ChatValidationError } from './errors.js';
import { getReadyRecentChatIndexEntry, refreshRecentChatIndexEntry } from './recent-index.js';
import { resolveAvatarDirectoryName } from './transforms.js';

const LAST_GENERATION_ID_TTL_MS = 60_000;
const lastChatGenerationIdByPath = new Map();

export function readLastChatGenerationId(cacheKey) {
    if (!cacheKey) {
        return '';
    }
    const entry = lastChatGenerationIdByPath.get(cacheKey);
    return entry && typeof entry.value === 'string' ? entry.value : '';
}

export function writeLastChatGenerationId(cacheKey, generationId) {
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

export function getGenerationIdCacheKey(resolved) {
    if (resolved.logicalFilePath) {
        return path.resolve(resolved.logicalFilePath);
    }
    return `repo:${resolved.handle}:${resolved.isGroup ? 'group' : 'char'}:${resolved.charDir}:${resolved.name}`;
}

export function resolveHandle(owner) {
    const handle = String(owner?.handle || '').trim();
    if (!handle) {
        throw new ChatValidationError('invalid_owner', 400);
    }
    return handle;
}

export function hasUnsafePathToken(value) {
    return value === '.' || value === '..' || /[/\\\x00]/.test(value);
}

export function resolveCharDirectory(rawCharDir, rawAvatarUrl) {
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

export function resolveIndexAvatar(charDir, rawAvatarUrl) {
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

export function normalizeOperations(operations) {
    if (Array.isArray(operations)) {
        return operations;
    }
    if (_.isObjectLike(operations)) {
        return [operations];
    }
    return [];
}

export function throwIfIntegrityConflict(err, fallbackExpected = '') {
    if (err instanceof ConflictError && err.code === 'integrity_mismatch') {
        throw new ChatIntegrityConflictError({
            currentIntegrity: typeof err.details?.actual === 'string' ? err.details.actual : '',
            expectedIntegrity: typeof err.details?.expected === 'string' ? err.details.expected : fallbackExpected,
        });
    }
    throw err;
}

export function assertIntegrityMatchesExpected(existing, expectedSlug, force) {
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

export { withOptionalSyncGate };

export async function afterChatWrite(
    owner,
    targetMeta,
    { header, body, integrity, contextLabel = 'write', skipBackup = false, indexOverrides } = {},
) {
    if (!skipBackup && owner?.directories?.backups && targetMeta.backupName) {
        const hasPreloaded = header !== undefined && Array.isArray(body);
        const backupPromise = scheduleChatBackup({
            handle: targetMeta.handle,
            backupName: targetMeta.backupName,
            backupDirectory: owner.directories.backups,
            ...(hasPreloaded
                ? { header, body, integrity }
                : {
                    loadChat: () => getChatRepo().get(
                        targetMeta.handle,
                        targetMeta.charDir,
                        targetMeta.name,
                        targetMeta.repoOptions,
                    ),
                }),
            contextLabel,
        });
        if (backupPromise && typeof backupPromise.then === 'function') {
            await backupPromise;
        }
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

export async function appendChatNamesToGroup(handle, parentGroupId, chatNames) {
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

export function isGroupChatMember(liveGroup, chatId) {
    if (!liveGroup || typeof liveGroup !== 'object') {
        return false;
    }
    const prevChats = Array.isArray(liveGroup.chats) ? liveGroup.chats.map(String) : [];
    const activeChatId = String(liveGroup.chat_id ?? '');
    return prevChats.includes(chatId) || activeChatId === chatId;
}
