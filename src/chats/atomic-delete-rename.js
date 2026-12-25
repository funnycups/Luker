import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import _ from 'lodash';
import sanitize from 'sanitize-filename';

import { readCharacterChatPointer, resolveCharacterCardPath, writeCharacterChatPointer } from '../characters/chat-pointer.js';
import { CharacterValidationError } from '../characters/errors.js';
import { withCharacterFileLocks } from '../characters/locks.js';
import { ConflictError, UnreadableResourceError } from '../storage/errors.js';
import { getChatRepo, getGroupRepo, getSettingsRepo, getStorageEngine, getWorldInfoRepo } from '../storage/index.js';
import { cloneJsonRecord, encodeJsonPointerSegment, isPlainRecord } from '../storage/json-utils.js';
import { resolveConfinedMediaPath } from '../storage/media-path-guard.js';
import { stripJsonlExt } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { resolveWorldIdentityKey, withCompositeWorldMutation, withWorldReferenceOperation } from '../storage/world-reference-coordination.js';
import { buildWorldSettingsCleanupPlan } from '../storage/world-settings-cleanup.js';
import { rollbackStagedTrashEntry, stageTrashEntry } from '../trash/service.js';
import { isPathUnderParent } from '../util.js';
import {
    hasUnsafePathToken,
    isGroupChatMember,
    resolveCharDirectory,
    resolveChatTarget,
    resolveHandle,
    resolveIndexAvatar,
    withOptionalSyncGate,
} from './common.js';
import { ChatValidationError } from './errors.js';
import {
    deleteRecentChatIndexEntry,
    getReadyRecentChatIndexEntry,
    invalidateRecentChatIndex,
    refreshRecentChatIndexEntry,
} from './recent-index.js';
import { normalizeRecentChatSortTime } from './transforms.js';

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

    const seenDisk = new Set();
    const validated = [];

    for (const rawPath of mediaPaths) {
        if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0') || !rawPath.startsWith('/')) {
            throw new ChatValidationError('invalid_media_path', 400);
        }
        const resolved = await resolveConfinedMediaPath(resolvedRoot, rawPath, {
            allowedRoots: [userImagesDir],
            userImagesDir,
            allowSandboxTmp: false,
            rejectSymlinks: true,
            requireFile: true,
            mustExist: false,
        });
        if (!resolved) {
            throw new ChatValidationError('invalid_media_path', 400);
        }
        if (seenDisk.has(resolved.diskPath)) {
            continue;
        }
        seenDisk.add(resolved.diskPath);
        if (!resolved.exists) {
            continue;
        }
        validated.push({
            clientPath: resolved.clientPath,
            diskPath: resolved.diskPath,
        });
    }

    return validated;
}

async function captureChatAndStates(chatRepo, handle, charDir, chatName, repoOptions, { allowUnreadable = false } = {}) {
    let record;
    try {
        record = await chatRepo.get(handle, charDir, chatName, repoOptions);
    } catch (err) {
        if (err instanceof UnreadableResourceError) {
            if (allowUnreadable) {
                console.warn(`[chats] force-deleting unreadable chat "${chatName}"`);
                return { unreadable: true, record: null, states: {} };
            }
            throw new ChatValidationError('invalid_resource', 422);
        }
        throw err;
    }
    if (!record) {
        return null;
    }
    const namespaces = await chatRepo.listStateNamespaces(handle, charDir, chatName, repoOptions);
    const states = {};
    if (namespaces.length > 0) {
        try {
            const batch = await chatRepo.getStateBatch(handle, charDir, chatName, namespaces, repoOptions);
            for (const [ns, doc] of Object.entries(batch || {})) {
                if (doc !== null && doc !== undefined) {
                    states[ns] = cloneJsonRecord(doc);
                }
            }
        } catch (err) {
            if (err instanceof UnreadableResourceError) {
                if (allowUnreadable) {
                    console.warn(`[chats] force-deleting unreadable chat state for "${chatName}": ${err.message}`);
                    for (const ns of namespaces) {
                        try {
                            const doc = await chatRepo.getState(handle, charDir, chatName, ns, repoOptions);
                            if (doc !== null && doc !== undefined) {
                                states[ns] = cloneJsonRecord(doc);
                            }
                        } catch (nsErr) {
                            if (!(nsErr instanceof UnreadableResourceError)) {
                                throw nsErr;
                            }
                            console.warn(`[chats] skipping unreadable chat state "${chatName}" [${ns}]: ${nsErr.message}`);
                        }
                    }
                    return { unreadable: true, record: cloneJsonRecord(record), states };
                }
                throw new ChatValidationError('invalid_resource', 422);
            }
            throw err;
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
        let info;
        try {
            info = await chatRepo.getInfo(handle, charDir, entry.key.name, { isGroup: false });
        } catch (err) {
            if (!(err instanceof UnreadableResourceError)) {
                throw err;
            }
            console.warn(`selectNewestRemainingSoloChat: skipping unreadable chat ${charDir}/${entry.key.name}`, err.message);
            continue;
        }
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
        return null;
    }
    summaries.sort((a, b) => b.sortTime - a.sortTime);
    return summaries[0].name;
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

                    const prevGroupChats = groupMode && Array.isArray(liveGroup.chats)
                        ? liveGroup.chats.map(String)
                        : [];
                    const prevGroupChatId = groupMode ? String(liveGroup.chat_id ?? '') : '';
                    const inGroupChats = groupMode && isGroupChatMember(liveGroup, resolved.name);
                    if (groupMode && !inGroupChats) {
                        throw new ChatValidationError('chat_not_found', 404);
                    }

                    const captured = await captureChatAndStates(
                        chatRepo,
                        handle,
                        resolved.charDir,
                        resolved.name,
                        resolved.repoOptions,
                        { allowUnreadable: undoable === false },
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
                        ? await buildWorldSettingsCleanupPlan({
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
                            if (captured.record) {
                                rollbacks.push(async () => {
                                    await chatRepo.saveRaw(handle, resolved.charDir, resolved.name, captured.record, resolved.repoOptions);
                                    for (const [ns, stateDoc] of Object.entries(captured.states)) {
                                        await chatRepo.setState(handle, resolved.charDir, resolved.name, ns, stateDoc, resolved.repoOptions);
                                    }
                                });
                            }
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
                    }, { allowUnreadable: undoable === false });
                    if (!captured || captured.unreadable) {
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

                    let liveGroup = null;
                    if (groupMode) {
                        liveGroup = await groupRepo.get(handle, safeGroupId);
                        if (!liveGroup) {
                            throw new ChatValidationError('group_not_found', 404);
                        }
                        if (!isGroupChatMember(liveGroup, oldName)) {
                            throw new ChatValidationError('chat_not_found', 404);
                        }
                    }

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

                    if (groupMode) {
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
