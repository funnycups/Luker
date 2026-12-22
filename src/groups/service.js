import { randomUUID } from 'node:crypto';

import { deleteRecentChatIndexEntry, invalidateRecentChatIndex } from '../chats/recent-index.js';
import { isChatIntegrityCheckEnabled } from '../chats/backups.js';
import {
    convertSoloChatToGroup,
    deleteGroupAtomic,
    importGroupChat,
    listGroupChats,
    resolveChatTarget,
    saveChat,
} from '../chats/service.js';
import { getChatRepo, getGroupRepo, getStorageEngine } from '../storage/index.js';
import { cloneJsonRecord, isPlainRecord } from '../storage/json-utils.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { withCompositeWorldMutation } from '../storage/world-reference-coordination.js';
import { withOptionalSyncGate } from '../trash/service.js';
import { color } from '../util.js';
import { GroupNotFoundError, GroupValidationError } from './errors.js';

export {
    convertSoloChatToGroup,
    deleteGroupAtomic,
    importGroupChat,
    listGroupChats,
};

function resolveOwner(owner) {
    const handle = String(owner?.handle || '').trim();
    if (!handle) {
        throw new GroupValidationError('Invalid group owner: missing handle.');
    }
    return {
        handle,
        directories: owner?.directories ?? null,
    };
}

function assertSafeGroupId(rawId, field = 'id') {
    if (typeof rawId !== 'string') {
        throw new GroupValidationError(`Expected a non-empty string for ${field}.`);
    }
    const trimmed = rawId.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\\x00]/.test(trimmed)) {
        throw new GroupValidationError(`Invalid ${field}.`);
    }
    return trimmed;
}

function warnAndStripDeprecatedGroupMetadata(groupData) {
    if (!isPlainRecord(groupData)) {
        return;
    }
    for (const key of ['chat_metadata', 'past_metadata']) {
        if (Object.hasOwn(groupData, key)) {
            console.warn(color.yellow(`Group JSON data for "${groupData.id}" contains deprecated key "${key}".`));
            delete groupData[key];
        }
    }
}

/**
 * Lists all groups for `owner` joined with member chat stats.
 * @param {{ handle: string, directories?: object }} owner
 * @returns {Promise<object[]>}
 */
export async function listGroups(owner) {
    const { handle } = resolveOwner(owner);
    return getGroupRepo().listWithChatStats(handle);
}

/**
 * Returns a snapshot of all groups joined with member chat stats.
 * @param {{ handle: string, directories?: object }} owner
 * @returns {Promise<object[]>}
 */
export async function getGroupsSnapshot(owner) {
    return listGroups(owner);
}

/**
 * Reads a single group record by ID, returning `null` if absent.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} id
 * @returns {Promise<object | null>}
 */
export async function getGroup(owner, id) {
    const { handle } = resolveOwner(owner);
    const safeId = assertSafeGroupId(id);
    return getGroupRepo().get(handle, safeId);
}

/**
 * Creates a new group record with a generated UUID and saves it via `GroupRepo`.
 * @param {{ handle: string, directories?: object }} owner
 * @param {Record<string, any>} data
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function createGroup(owner, data, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    if (!isPlainRecord(data)) {
        throw new GroupValidationError('Expected a group metadata object.');
    }
    warnAndStripDeprecatedGroupMetadata(cloneJsonRecord(data));
    const id = randomUUID();
    const groupMetadata = {
        id,
        name: data.name ?? 'New Group',
        members: data.members ?? [],
        avatar_url: data.avatar_url,
        allow_self_responses: !!data.allow_self_responses,
        activation_strategy: data.activation_strategy ?? 0,
        generation_mode: data.generation_mode ?? 0,
        disabled_members: data.disabled_members ?? [],
        fav: data.fav,
        chat_id: data.chat_id ?? id,
        chats: data.chats ?? [id],
        auto_mode_delay: data.auto_mode_delay ?? 5,
        generation_mode_join_prefix: data.generation_mode_join_prefix ?? '',
        generation_mode_join_suffix: data.generation_mode_join_suffix ?? '',
    };
    assertWritable();
    await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        withCompositeWorldMutation(getStorageEngine(), resolvedOwner.handle, [], () =>
            getGroupRepo().save(resolvedOwner.handle, id, groupMetadata)));
    return groupMetadata;
}

/**
 * Updates an existing group record via `GroupRepo`.
 * @param {{ handle: string, directories?: object }} owner
 * @param {Record<string, any>} data
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true }>}
 */
export async function editGroup(owner, data, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    if (!isPlainRecord(data)) {
        throw new GroupValidationError('Expected a group metadata object.');
    }
    const id = assertSafeGroupId(data.id);
    const nextDoc = cloneJsonRecord(data);
    warnAndStripDeprecatedGroupMetadata(nextDoc);
    assertWritable();
    await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        withCompositeWorldMutation(getStorageEngine(), resolvedOwner.handle, [], () =>
            getGroupRepo().save(resolvedOwner.handle, id, nextDoc)));
    return { ok: true };
}

/**
 * Deletes a group and its member chats via `GroupRepo`, invalidating
 * `recentChatIndex` whenever member chats were removed.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} id
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, deleted: boolean, chatsDeleted: number }>}
 */
export async function deleteGroup(owner, id, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const safeId = assertSafeGroupId(id);
    assertWritable();
    const result = await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        withCompositeWorldMutation(getStorageEngine(), resolvedOwner.handle, [], async () => {
            const deleted = await getGroupRepo().delete(resolvedOwner.handle, safeId);
            if (deleted.chatsDeleted > 0) {
                await invalidateRecentChatIndex(resolvedOwner);
            }
            return deleted;
        }));
    return { ok: true, deleted: result.deleted, chatsDeleted: result.chatsDeleted };
}

/**
 * Saves a group chat and registers its ID in the target group's `chats` list
 * within a single sync write gate, rolling back a newly created chat if group
 * registration fails.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{
 *   id: string,
 *   chatData: any[],
 *   registerGroupId: string,
 *   force?: boolean,
 *   isNewChat?: boolean,
 *   checkIntegrity?: boolean,
 *   allowHeaderless?: boolean,
 *   syncGate?: boolean,
 * }} params
 * @returns {Promise<{ ok: true, integrity: string, group: Record<string, any> }>}
 */
export async function saveGroupChatAndRegister(owner, {
    id,
    chatData,
    registerGroupId,
    force = false,
    isNewChat = false,
    checkIntegrity = isChatIntegrityCheckEnabled(),
    allowHeaderless = true,
    syncGate = true,
} = {}) {
    const resolvedOwner = resolveOwner(owner);
    const safeChatId = assertSafeGroupId(id, 'id');
    const safeGroupId = assertSafeGroupId(registerGroupId, 'registerGroupId');
    if (!Array.isArray(chatData)) {
        throw new GroupValidationError('chatData must be an array.');
    }
    const targetMeta = resolveChatTarget(resolvedOwner, { isGroup: true, id: safeChatId });
    assertWritable();

    return withOptionalSyncGate(resolvedOwner, syncGate, () =>
        withCompositeWorldMutation(getStorageEngine(), resolvedOwner.handle, [], async () => {
            const groupRepo = getGroupRepo();
            const chatRepo = getChatRepo();
            const group = await groupRepo.get(resolvedOwner.handle, safeGroupId);
            if (!group) {
                throw new GroupNotFoundError('Group not found.', { details: { id: safeGroupId } });
            }

            const chatExisted = await chatRepo.exists(resolvedOwner.handle, '', targetMeta.name, targetMeta.repoOptions);

            const { integrity } = await saveChat(
                resolvedOwner,
                { isGroup: true, id: targetMeta.name, parentGroupId: safeGroupId },
                {
                    chatData,
                    force,
                    isNewChat,
                    checkIntegrity,
                    allowHeaderless,
                    syncGate: false,
                },
            );

            const existingChats = Array.isArray(group.chats) ? group.chats : [];
            const needsUpdate = !existingChats.includes(targetMeta.name);
            const nextGroup = needsUpdate
                ? { ...cloneJsonRecord(group), chats: [...existingChats, targetMeta.name] }
                : group;

            if (needsUpdate) {
                try {
                    await groupRepo.save(resolvedOwner.handle, safeGroupId, nextGroup);
                } catch (err) {
                    if (!chatExisted) {
                        try {
                            await chatRepo.delete(resolvedOwner.handle, '', targetMeta.name, targetMeta.repoOptions);
                            if (targetMeta.logicalFilePath) {
                                await deleteRecentChatIndexEntry(resolvedOwner, targetMeta.logicalFilePath);
                            }
                        } catch (rollbackErr) {
                            console.error('[groups] failed to roll back newly saved group chat:', rollbackErr);
                        }
                    }
                    throw err;
                }
            }

            return { ok: true, integrity, group: nextGroup };
        }));
}
