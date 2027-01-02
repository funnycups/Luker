import { Buffer } from 'node:buffer';
import path from 'node:path';

import sanitize from 'sanitize-filename';

import { writeCharacterChatPointer } from '../characters/chat-pointer.js';
import { getChatRepo, getGroupRepo, getStorageEngine } from '../storage/index.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { cloneJsonRecord } from '../storage/json-utils.js';
import { stripJsonlExt } from '../storage/name-validation.js';
import { withCompositeWorldMutation, withWorldReferenceOperation } from '../storage/world-reference-coordination.js';
import { assertWithinUserQuota, evictStorageUsageCache } from '../users/quota-middleware.js';
import { humanizedDateTime, isPathUnderParent } from '../util.js';
import {
    afterChatWrite,
    appendChatNamesToGroup,
    hasUnsafePathToken,
    isGroupChatMember,
    resolveCharDirectory,
    resolveChatTarget,
    resolveHandle,
    resolveIndexAvatar,
    withOptionalSyncGate,
} from './common.js';
import { ChatValidationError } from './errors.js';
import { parseCharacterJsonImport, parseCharacterJsonlImport, parseGroupJsonlImport } from './importers.js';
import { deleteRecentChatIndexEntry, getReadyRecentChatIndexEntry, refreshRecentChatIndexEntry } from './recent-index.js';
import { buildMergedBodyAndHeader, buildSplitSegments, resolveAvailableTargetName } from './transforms.js';

function estimateSerializedChatBytes(header, body) {
    let total = Buffer.byteLength(JSON.stringify(header ?? {}), 'utf8') + 1;
    if (Array.isArray(body)) {
        for (const message of body) {
            total += Buffer.byteLength(JSON.stringify(message), 'utf8') + 1;
        }
    }
    return total;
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

        const outputBytes = estimateSerializedChatBytes(built.header, built.body);
        await assertWithinUserQuota(owner, outputBytes);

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
        evictStorageUsageCache(handle);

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
        const totalOutputBytes = plans.reduce(
            (sum, plan) => sum + estimateSerializedChatBytes(plan.header, plan.body),
            0,
        );
        await assertWithinUserQuota(owner, totalOutputBytes);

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
        if (writtenEntries.length > 0) {
            evictStorageUsageCache(handle);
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

    const engine = getStorageEngine();
    return withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(engine, handle, () =>
            withCompositeWorldMutation(engine, handle, [], async () => {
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

                let groupUpdatePlans = [];
                let matchedParentGroupId = '';
                const groupRepo = groupMode ? getGroupRepo() : null;
                if (groupMode && groupRepo) {
                    const groupRefs = await groupRepo.list(handle);
                    for (const ref of groupRefs) {
                        const gid = ref?.key?.id;
                        if (!gid) {
                            continue;
                        }
                        const groupDoc = await groupRepo.get(handle, gid);
                        if (!groupDoc || !isGroupChatMember(groupDoc, oldName)) {
                            continue;
                        }
                        if (!matchedParentGroupId) {
                            matchedParentGroupId = String(groupDoc.id ?? gid);
                        }
                        const prevChats = Array.isArray(groupDoc.chats) ? groupDoc.chats.map(String) : [];
                        const nextChats = [];
                        const seen = new Set();
                        for (const rawId of prevChats) {
                            const mapped = stripJsonlExt(rawId.trim()) === oldName ? newName : rawId;
                            if (!seen.has(mapped)) {
                                seen.add(mapped);
                                nextChats.push(mapped);
                            }
                        }
                        const wasActiveChat = stripJsonlExt(String(groupDoc.chat_id ?? '').trim()) === oldName;
                        const nextGroup = {
                            ...cloneJsonRecord(groupDoc),
                            chats: nextChats,
                            ...(wasActiveChat ? { chat_id: newName } : {}),
                        };
                        groupUpdatePlans.push({
                            groupId: String(gid),
                            prevGroup: cloneJsonRecord(groupDoc),
                            nextGroup,
                        });
                    }
                }

                const rollbacks = [];
                try {
                    await repo.rename(handle, resolvedCharDir, oldName, newName, {
                        isGroup: groupMode,
                        groupId: oldGroupId,
                    });
                    rollbacks.push(() => repo.rename(handle, resolvedCharDir, newName, oldName, {
                        isGroup: groupMode,
                        groupId: newGroupId,
                    }));

                    for (const plan of groupUpdatePlans) {
                        await groupRepo.save(handle, plan.groupId, plan.nextGroup);
                        rollbacks.push(() => groupRepo.save(handle, plan.groupId, plan.prevGroup));
                    }
                } catch (err) {
                    for (let i = rollbacks.length - 1; i >= 0; i--) {
                        try {
                            await rollbacks[i]();
                        } catch (rollbackErr) {
                            console.error('[chats] failed to roll back renameChat step:', rollbackErr);
                        }
                    }
                    throw err;
                }

                if (oldLogicalPath) {
                    await deleteRecentChatIndexEntry(owner, oldLogicalPath);
                }
                if (newLogicalPath) {
                    const avatarOverride = groupMode ? '' : resolveIndexAvatar(resolvedCharDir, avatar);
                    const groupOverride = groupMode ? String(previousRecentEntry?.group || matchedParentGroupId || '') : '';
                    await refreshRecentChatIndexEntry(owner, newLogicalPath, {
                        avatar: avatarOverride,
                        group: groupOverride,
                    });
                    if (groupMode && !groupOverride && !(await getReadyRecentChatIndexEntry(owner, newLogicalPath))) {
                        await refreshRecentChatIndexEntry(owner, newLogicalPath, { group: newName });
                    }
                }

                return { sanitizedFileName: newName };
            })));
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
        syncCharacterPointer = false,
        syncGate = true,
    } = {},
) {
    const handle = resolveHandle(owner);
    const charDir = resolveCharDirectory('', avatarUrl);
    const targetName = typeof newName === 'string' ? newName : '';
    if (!charDir || !targetName) {
        throw new ChatValidationError('invalid_request', 400);
    }
    assertWritable();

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

                const namePatchOps = [];
                existing.body.forEach((message, index) => {
                    if (!message || typeof message !== 'object') {
                        return;
                    }
                    if (message.is_user || message.is_system || message.extra?.type === 'narrator') {
                        return;
                    }
                    if (message.name === undefined || message.name === targetName) {
                        return;
                    }
                    namePatchOps.push(
                        { op: 'test', path: `/body/${index}/name`, value: message.name },
                        { op: 'replace', path: `/body/${index}/name`, value: targetName },
                    );
                });
                const changed = namePatchOps.length > 0;

                const shouldRenameFile = Boolean(oldPrefix && chatName.startsWith(oldPrefix));
                const renamedBase = shouldRenameFile
                    ? `${targetName} - ${chatName.slice(oldPrefix.length)}`
                    : '';
                const willRenameFile = Boolean(shouldRenameFile && renamedBase && renamedBase !== chatName);
                let savedIntegrity = existing.integrity ?? '';

                if (changed) {
                    const saved = await repo.patch(
                        handle,
                        charDir,
                        chatName,
                        namePatchOps,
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

        if (syncCharacterPointer && renamedActiveChat) {
            await writeCharacterChatPointer(owner, avatarUrl, renamedActiveChat);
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
    const engine = getStorageEngine();

    return withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(engine, resolved.handle, () =>
            withCompositeWorldMutation(engine, resolved.handle, [], async () => {
                const repo = getChatRepo();
                const existing = await repo.exists(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
                if (!existing) {
                    throw new ChatValidationError('chat_not_found', 400);
                }

                const groupRepo = resolved.isGroup ? getGroupRepo() : null;
                const groupUpdatePlans = [];
                if (resolved.isGroup && groupRepo) {
                    const groupRefs = await groupRepo.list(resolved.handle);
                    for (const ref of groupRefs) {
                        const gid = ref?.key?.id;
                        if (!gid) {
                            continue;
                        }
                        const groupDoc = await groupRepo.get(resolved.handle, gid);
                        if (!groupDoc || !isGroupChatMember(groupDoc, resolved.name)) {
                            continue;
                        }
                        const prevChats = Array.isArray(groupDoc.chats) ? groupDoc.chats.map(String) : [];
                        const nextChats = prevChats.filter((id) => stripJsonlExt(id.trim()) !== resolved.name);
                        const wasActiveChat = stripJsonlExt(String(groupDoc.chat_id ?? '').trim()) === resolved.name;
                        const fallbackChatId = nextChats.length > 0 ? stripJsonlExt(nextChats[nextChats.length - 1].trim()) : '';
                        const nextGroup = {
                            ...cloneJsonRecord(groupDoc),
                            chats: nextChats,
                            ...(wasActiveChat ? { chat_id: fallbackChatId } : {}),
                        };
                        groupUpdatePlans.push({
                            groupId: String(gid),
                            prevGroup: cloneJsonRecord(groupDoc),
                            nextGroup,
                        });
                    }
                }

                let capturedChat = null;
                let capturedStates = {};
                if (groupUpdatePlans.length > 0) {
                    const record = await repo.get(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
                    if (record) {
                        capturedChat = cloneJsonRecord(record);
                        const namespaces = await repo.listStateNamespaces(
                            resolved.handle,
                            resolved.charDir,
                            resolved.name,
                            resolved.repoOptions,
                        );
                        if (namespaces.length > 0) {
                            const batch = await repo.getStateBatch(
                                resolved.handle,
                                resolved.charDir,
                                resolved.name,
                                namespaces,
                                resolved.repoOptions,
                            );
                            for (const [ns, doc] of Object.entries(batch || {})) {
                                if (doc !== null && doc !== undefined) {
                                    capturedStates[ns] = cloneJsonRecord(doc);
                                }
                            }
                        }
                    }
                }

                const rollbacks = [];
                try {
                    await repo.delete(resolved.handle, resolved.charDir, resolved.name, resolved.repoOptions);
                    if (capturedChat) {
                        rollbacks.push(async () => {
                            await repo.saveRaw(
                                resolved.handle,
                                resolved.charDir,
                                resolved.name,
                                capturedChat,
                                resolved.repoOptions,
                            );
                            for (const [ns, stateDoc] of Object.entries(capturedStates)) {
                                await repo.setState(
                                    resolved.handle,
                                    resolved.charDir,
                                    resolved.name,
                                    ns,
                                    stateDoc,
                                    resolved.repoOptions,
                                );
                            }
                        });
                    }

                    for (const plan of groupUpdatePlans) {
                        await groupRepo.save(resolved.handle, plan.groupId, plan.nextGroup);
                        rollbacks.push(() => groupRepo.save(resolved.handle, plan.groupId, plan.prevGroup));
                    }
                } catch (err) {
                    for (let i = rollbacks.length - 1; i >= 0; i--) {
                        try {
                            await rollbacks[i]();
                        } catch (rollbackErr) {
                            console.error('[chats] failed to roll back deleteChat step:', rollbackErr);
                        }
                    }
                    throw err;
                }

                if (resolved.logicalFilePath) {
                    await deleteRecentChatIndexEntry(owner, resolved.logicalFilePath);
                }
                return { ok: true };
            })));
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
                jsonData = JSON.parse(rawData.replace(/^\uFEFF/, ''));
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
            const finalBaseName = await resolveAvailableTargetName(repo, handle, resolvedCharDir, baseName, { isGroup: false });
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
 * Imports a group chat from JSONL text, optionally registering the imported
 * chat ID into `groupId`'s `chats` array within the same write gate and
 * rolling back the created chat if group registration fails.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ rawData: string, groupId?: string | null, syncGate?: boolean }} options
 * @returns {Promise<{ chatName: string, group?: Record<string, any> }>}
 */
export async function importGroupChat(owner, { rawData, groupId = null, syncGate = true } = {}) {
    const handle = resolveHandle(owner);
    const { header, body } = parseGroupJsonlImport(rawData);

    let normalizedGroupId = null;
    if (groupId !== null && groupId !== undefined && groupId !== '') {
        if (typeof groupId !== 'string') {
            throw new ChatValidationError('invalid_group_id', 400);
        }
        const trimmed = groupId.trim();
        if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\\x00]/.test(trimmed)) {
            throw new ChatValidationError('invalid_group_id', 400);
        }
        normalizedGroupId = trimmed;
    }

    return withOptionalSyncGate(owner, syncGate, async () => {
        const repo = getChatRepo();
        const groupRepo = normalizedGroupId ? getGroupRepo() : null;
        const targetGroup = normalizedGroupId ? await groupRepo.get(handle, normalizedGroupId) : null;
        if (normalizedGroupId && !targetGroup) {
            throw new ChatValidationError('group_not_found', 404);
        }

        const chatName = await resolveAvailableTargetName(repo, handle, '', humanizedDateTime(), { isGroup: true });
        const targetMeta = resolveChatTarget(owner, {
            isGroup: true,
            groupId: chatName,
            parentGroupId: normalizedGroupId || '',
        });
        await repo.save(handle, '', chatName, header, body, null, targetMeta.repoOptions);

        let nextGroup = null;
        if (normalizedGroupId && targetGroup) {
            const existingChats = Array.isArray(targetGroup.chats) ? targetGroup.chats : [];
            nextGroup = existingChats.includes(chatName)
                ? targetGroup
                : { ...cloneJsonRecord(targetGroup), chats: [...existingChats, chatName] };
            try {
                await groupRepo.save(handle, normalizedGroupId, nextGroup);
            } catch (err) {
                try {
                    await repo.delete(handle, '', chatName, targetMeta.repoOptions);
                } catch (rollbackErr) {
                    console.error('[chats] failed to roll back imported group chat:', rollbackErr);
                }
                throw err;
            }
        }

        await afterChatWrite(owner, targetMeta, { skipBackup: true });
        return nextGroup ? { chatName, group: nextGroup } : { chatName };
    });
}
