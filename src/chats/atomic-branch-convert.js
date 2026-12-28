import { randomUUID } from 'node:crypto';

import sanitize from 'sanitize-filename';

import { readCharacterChatPointer, resolveCharacterCardPath } from '../characters/chat-pointer.js';
import { CharacterValidationError } from '../characters/errors.js';
import { withCharacterFileLocks } from '../characters/locks.js';
import { ConflictError, PatchMissingParentError, PatchTestFailedError } from '../storage/errors.js';
import { getChatRepo, getGroupRepo, getSettingsRepo, getStorageEngine } from '../storage/index.js';
import { cloneJsonRecord, encodeJsonPointerSegment, isPlainRecord } from '../storage/json-utils.js';
import { assertSafeRepoName, MAX_NAME_LEN, stripJsonlExt } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { withCompositeWorldMutation, withWorldReferenceOperation } from '../storage/world-reference-coordination.js';
import { humanizedDateTime } from '../util.js';
import {
    afterChatWrite,
    hasUnsafePathToken,
    isGroupChatMember,
    resolveCharDirectory,
    resolveChatTarget,
    resolveHandle,
    resolveIndexAvatar,
    throwIfIntegrityConflict,
    withOptionalSyncGate,
} from './common.js';
import { ChatValidationError } from './errors.js';
import { createChatHeader, resolveAvailableTargetName } from './transforms.js';

const DEFAULT_BRANCH_SIDECAR_POLICY = Object.freeze({
    mode: 'exclude_managed',
    excludeSuffixes: Object.freeze(['__floor_log', '__meta']),
});

const CONVERT_TO_GROUP_SIDECAR_POLICY = Object.freeze({
    mode: 'exclude_managed',
    excludeSuffixes: Object.freeze(['__meta']),
});

function normalizeCopySidecarsPolicy(copySidecars) {
    if (copySidecars === undefined || copySidecars === null) {
        return DEFAULT_BRANCH_SIDECAR_POLICY;
    }
    if (copySidecars === false) {
        return { mode: 'none', excludeSuffixes: [] };
    }
    if (typeof copySidecars !== 'object' || Array.isArray(copySidecars)) {
        throw new ChatValidationError('invalid_copy_sidecars', 400);
    }
    const mode = copySidecars.mode ?? 'exclude_managed';
    if (mode === 'none' || mode === 'all') {
        return { mode, excludeSuffixes: [] };
    }
    if (mode !== 'exclude_managed') {
        throw new ChatValidationError('invalid_copy_sidecars', 400);
    }
    const rawSuffixes = copySidecars.excludeSuffixes === undefined
        ? DEFAULT_BRANCH_SIDECAR_POLICY.excludeSuffixes
        : copySidecars.excludeSuffixes;
    if (!Array.isArray(rawSuffixes) || rawSuffixes.some((s) => typeof s !== 'string' || !s)) {
        throw new ChatValidationError('invalid_copy_sidecars', 400);
    }
    return { mode: 'exclude_managed', excludeSuffixes: [...rawSuffixes] };
}

function filterSidecarNamespaces(namespaces, policy) {
    if (!Array.isArray(namespaces) || namespaces.length === 0 || policy.mode === 'none') {
        return [];
    }
    if (policy.mode === 'all') {
        return [...namespaces];
    }
    return namespaces.filter((ns) => !policy.excludeSuffixes.some((suffix) => ns.endsWith(suffix)));
}

function stripBranchDecorators(name) {
    let cleanName = String(name || '').replace(/\.jsonl$/i, '');
    cleanName = cleanName.replace(/ - Branch #\d+$/, '');
    cleanName = cleanName.replace(/^Branch #\d+ - /, '');
    return cleanName;
}

async function resolveUniqueBranchTargetName(chatRepo, handle, resolvedCharDir, sourceName, repoOpts, existingGroupChats = []) {
    const base = stripBranchDecorators(sourceName) || 'Branch';
    const groupSet = new Set(existingGroupChats.map(String));
    for (let i = 1; ; i++) {
        const candidate = `${base} - Branch #${i}`;
        if (Buffer.byteLength(candidate, 'utf8') > MAX_NAME_LEN) {
            throw new ConflictError('target_name_exhausted', { sourceName });
        }
        if (groupSet.has(candidate)) {
            continue;
        }
        if (await chatRepo.exists(handle, resolvedCharDir, candidate, repoOpts)) {
            continue;
        }
        const orphanStates = await chatRepo.listStateNamespaces(handle, resolvedCharDir, candidate, repoOpts);
        if (orphanStates.length > 0) {
            continue;
        }
        return candidate;
    }
}

async function resolveUniqueGroupDisplayName(groupRepo, handle, baseName) {
    const existingEntries = await groupRepo.listWithChatStats(handle);
    const taken = new Set(existingEntries.map((g) => String(g?.name ?? '')));
    if (!taken.has(baseName)) {
        return baseName;
    }
    for (let i = 1; ; i++) {
        const candidate = `${baseName} (${i})`;
        if (!taken.has(candidate)) {
            return candidate;
        }
    }
}

function applySwipeSelectionToMessage(targetMessage, swipeId) {
    if (!isPlainRecord(targetMessage) || !Array.isArray(targetMessage.swipes)) {
        throw new ChatValidationError('invalid_swipe_id', 400);
    }
    if (!Number.isInteger(swipeId) || swipeId < 0 || swipeId >= targetMessage.swipes.length) {
        throw new ChatValidationError('invalid_swipe_id', 400);
    }
    if (typeof targetMessage.swipes[swipeId] !== 'string') {
        throw new ChatValidationError('invalid_swipe_id', 400);
    }

    targetMessage.swipe_id = swipeId;
    if (!Array.isArray(targetMessage.swipe_info)) {
        targetMessage.swipe_info = targetMessage.swipes.map(() => ({
            send_date: targetMessage.send_date,
            extra: {},
        }));
    }

    const targetSwipeInfo = targetMessage.swipe_info[swipeId];
    targetMessage.mes = targetMessage.swipes[swipeId];
    if (targetSwipeInfo?.send_date !== undefined) {
        targetMessage.send_date = targetSwipeInfo.send_date;
    } else {
        delete targetMessage.send_date;
    }
    if (targetSwipeInfo?.gen_started !== undefined) {
        targetMessage.gen_started = targetSwipeInfo.gen_started;
    } else {
        delete targetMessage.gen_started;
    }
    if (targetSwipeInfo?.gen_finished !== undefined) {
        targetMessage.gen_finished = targetSwipeInfo.gen_finished;
    } else {
        delete targetMessage.gen_finished;
    }
    targetMessage.extra = isPlainRecord(targetSwipeInfo?.extra)
        ? cloneJsonRecord(targetSwipeInfo.extra)
        : {};
}

function estimateChatByteSize(header, body) {
    const headerLine = header ? JSON.stringify(header) : '';
    const bodyLines = Array.isArray(body) && body.length > 0
        ? body.map((m) => JSON.stringify(m)).join('\n')
        : '';
    const serialized = bodyLines ? `${headerLine}\n${bodyLines}` : headerLine;
    return Buffer.byteLength(serialized, 'utf8');
}

/**
 * Atomically creates a branched or checkpointed chat truncated at `mesId` (optionally
 * selecting `swipeId`), copies allowed chat state sidecars while excluding managed
 * log/metadata sidecars by default, appends the new chat to `group.chats` for group
 * branches, and writes `extra.branches` or `extra.bookmark_link` back to the source
 * message atomically with full rollback on failure.
 *
 * @param {{ handle: string, directories?: object }} owner
 * @param {{
 *   isGroup?: boolean,
 *   avatarUrl?: string,
 *   charDir?: string,
 *   groupId?: string,
 *   sourceChatFile: string,
 *   mesId: number,
 *   swipeId?: number | null,
 *   targetChatFile?: string,
 *   mode?: 'branch' | 'checkpoint',
 *   bookmarkName?: string,
 *   copySidecars?: false | { mode?: 'exclude_managed' | 'all' | 'none', excludeSuffixes?: string[] },
 *   syncGate?: boolean,
 * }} options
 * @returns {Promise<{
 *   ok: true,
 *   newChatFile: string,
 *   updatedGroup: object | null,
 *   sourceIntegrity: string,
 *   sourceMessageExtra: object,
 * }>}
 */
export async function branchChatAtomic(
    owner,
    {
        isGroup = false,
        avatarUrl = '',
        charDir = '',
        groupId = '',
        sourceChatFile,
        mesId,
        swipeId = null,
        targetChatFile,
        mode = 'branch',
        bookmarkName = '',
        copySidecars,
        syncGate = true,
    } = {},
) {
    const handle = resolveHandle(owner);
    const groupMode = Boolean(isGroup);
    const safeGroupId = groupMode ? String(groupId ?? '').trim() : '';
    if (groupMode && (!safeGroupId || hasUnsafePathToken(safeGroupId))) {
        throw new ChatValidationError('invalid_target', 400);
    }

    const resolvedCharDir = groupMode ? '' : resolveCharDirectory(charDir, avatarUrl);
    const rawSourceBase = stripJsonlExt(String(sourceChatFile ?? '').trim());
    const safeSourceName = sanitize(rawSourceBase);
    if (!rawSourceBase || !safeSourceName || hasUnsafePathToken(safeSourceName) || safeSourceName !== rawSourceBase) {
        throw new ChatValidationError('invalid_target', 400);
    }

    if (mode !== 'branch' && mode !== 'checkpoint') {
        throw new ChatValidationError('invalid_branch_mode', 400);
    }

    if (typeof mesId !== 'number' || !Number.isInteger(mesId) || mesId < 0) {
        throw new ChatValidationError('invalid_message_id', 400);
    }

    const hasSwipeSelection = swipeId !== undefined && swipeId !== null;
    if (hasSwipeSelection && (typeof swipeId !== 'number' || !Number.isInteger(swipeId) || swipeId < 0)) {
        throw new ChatValidationError('invalid_swipe_id', 400);
    }

    const sidecarPolicy = normalizeCopySidecarsPolicy(copySidecars);

    let explicitTargetName = null;
    if (targetChatFile !== undefined && targetChatFile !== null) {
        if (typeof targetChatFile !== 'string') {
            throw new ChatValidationError('invalid_target', 400);
        }
        const rawTargetBase = stripJsonlExt(targetChatFile.trim());
        if (!rawTargetBase || hasUnsafePathToken(rawTargetBase)) {
            throw new ChatValidationError('invalid_target', 400);
        }
        assertSafeRepoName(rawTargetBase, { field: 'targetChatFile' });
        explicitTargetName = rawTargetBase;
    }

    let resolvedBookmarkName = '';
    if (bookmarkName !== undefined && bookmarkName !== null) {
        if (typeof bookmarkName !== 'string') {
            throw new ChatValidationError('invalid_target', 400);
        }
        const rawBookmarkBase = stripJsonlExt(bookmarkName.trim());
        if (rawBookmarkBase) {
            if (hasUnsafePathToken(rawBookmarkBase)) {
                throw new ChatValidationError('invalid_target', 400);
            }
            assertSafeRepoName(rawBookmarkBase, { field: 'bookmarkName' });
            resolvedBookmarkName = rawBookmarkBase;
        }
    }

    if (mode === 'checkpoint') {
        if (!explicitTargetName && !resolvedBookmarkName) {
            throw new ChatValidationError('target_name_required', 400);
        }
        if (explicitTargetName && resolvedBookmarkName && explicitTargetName !== resolvedBookmarkName) {
            throw new ChatValidationError('invalid_target', 400);
        }
        if (!explicitTargetName) {
            explicitTargetName = resolvedBookmarkName;
        }
    }

    assertWritable();

    const engine = getStorageEngine();
    return withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(engine, handle, () =>
            withCompositeWorldMutation(engine, handle, [], async () => {
                const chatRepo = getChatRepo();
                const groupRepo = getGroupRepo();

                let liveGroup = null;
                let prevGroupChats = [];
                if (groupMode) {
                    liveGroup = await groupRepo.get(handle, safeGroupId);
                    if (!liveGroup) {
                        throw new ChatValidationError('group_not_found', 404);
                    }
                    prevGroupChats = Array.isArray(liveGroup.chats) ? liveGroup.chats.map(String) : [];
                    if (!isGroupChatMember(liveGroup, safeSourceName)) {
                        throw new ChatValidationError('chat_not_found', 404);
                    }
                }

                const sourceRepoOpts = groupMode
                    ? { isGroup: true, groupId: safeSourceName }
                    : { isGroup: false };

                const sourceChat = await chatRepo.get(handle, resolvedCharDir, safeSourceName, sourceRepoOpts);
                if (!sourceChat) {
                    throw new ChatValidationError('chat_not_found', 404);
                }

                const sourceBody = Array.isArray(sourceChat.body) ? sourceChat.body : [];
                if (sourceBody.length === 0 || mesId >= sourceBody.length) {
                    throw new ChatValidationError('invalid_message_id', 400);
                }

                const newChatFile = explicitTargetName ?? await resolveUniqueBranchTargetName(
                    chatRepo,
                    handle,
                    resolvedCharDir,
                    safeSourceName,
                    { isGroup: groupMode },
                    prevGroupChats,
                );

                const targetRepoOpts = groupMode
                    ? { isGroup: true, groupId: newChatFile }
                    : { isGroup: false };

                if (newChatFile === safeSourceName) {
                    throw new ConflictError('target_exists', { targetChatFile: newChatFile });
                }
                if (groupMode && prevGroupChats.includes(newChatFile)) {
                    throw new ConflictError('target_exists', { targetChatFile: newChatFile });
                }
                if (await chatRepo.exists(handle, resolvedCharDir, newChatFile, targetRepoOpts)) {
                    throw new ConflictError('target_exists', { targetChatFile: newChatFile });
                }
                if ((await chatRepo.listStateNamespaces(handle, resolvedCharDir, newChatFile, targetRepoOpts)).length > 0) {
                    throw new ConflictError('target_exists', { targetChatFile: newChatFile });
                }

                const branchedBody = cloneJsonRecord(sourceBody.slice(0, mesId + 1));
                if (hasSwipeSelection) {
                    applySwipeSelectionToMessage(branchedBody[mesId], swipeId);
                }

                const sourceHeader = isPlainRecord(sourceChat.header)
                    ? cloneJsonRecord(sourceChat.header)
                    : createChatHeader({});
                const sourceMeta = isPlainRecord(sourceHeader.chat_metadata)
                    ? cloneJsonRecord(sourceHeader.chat_metadata)
                    : {};
                const branchedHeader = {
                    ...sourceHeader,
                    chat_metadata: {
                        ...sourceMeta,
                        main_chat: safeSourceName,
                        integrity: randomUUID(),
                    },
                };

                const sourceNamespaces = await chatRepo.listStateNamespaces(
                    handle,
                    resolvedCharDir,
                    safeSourceName,
                    sourceRepoOpts,
                );
                const namespacesToCopy = filterSidecarNamespaces(sourceNamespaces, sidecarPolicy);
                const copiedStates = {};
                if (namespacesToCopy.length > 0) {
                    const batch = await chatRepo.getStateBatch(
                        handle,
                        resolvedCharDir,
                        safeSourceName,
                        namespacesToCopy,
                        sourceRepoOpts,
                    );
                    for (const ns of namespacesToCopy) {
                        const doc = batch?.[ns];
                        if (doc !== null && doc !== undefined) {
                            copiedStates[ns] = cloneJsonRecord(doc);
                        }
                    }
                }

                const rawSourceMessage = sourceBody[mesId];
                const targetSourceMessage = isPlainRecord(rawSourceMessage) ? cloneJsonRecord(rawSourceMessage) : {};
                const hasExistingExtra = isPlainRecord(rawSourceMessage)
                    && Object.prototype.hasOwnProperty.call(rawSourceMessage, 'extra');
                const nextExtra = isPlainRecord(targetSourceMessage.extra) ? cloneJsonRecord(targetSourceMessage.extra) : {};

                if (mode === 'checkpoint') {
                    nextExtra.bookmark_link = newChatFile;
                } else {
                    if (!Array.isArray(nextExtra.branches)) {
                        nextExtra.branches = [];
                    }
                    if (!nextExtra.branches.includes(newChatFile)) {
                        nextExtra.branches.push(newChatFile);
                    }
                }

                const sourcePatchOps = [
                    { op: 'test', path: `/body/${mesId}`, value: cloneJsonRecord(rawSourceMessage) },
                    ...(hasExistingExtra
                        ? [{ op: 'replace', path: `/body/${mesId}/extra`, value: cloneJsonRecord(nextExtra) }]
                        : (isPlainRecord(rawSourceMessage)
                            ? [{ op: 'add', path: `/body/${mesId}/extra`, value: cloneJsonRecord(nextExtra) }]
                            : [{ op: 'replace', path: `/body/${mesId}`, value: { ...targetSourceMessage, extra: cloneJsonRecord(nextExtra) } }])),
                ];

                const prevGroupSnapshot = groupMode ? cloneJsonRecord(liveGroup) : null;
                let updatedGroup = null;
                if (groupMode) {
                    updatedGroup = {
                        ...cloneJsonRecord(liveGroup),
                        chats: [...prevGroupChats, newChatFile],
                    };
                }

                const rollbacks = [];
                let savedBranchIntegrity = '';
                let savedSourceIntegrity = '';
                try {
                    const savedBranch = await chatRepo.save(
                        handle,
                        resolvedCharDir,
                        newChatFile,
                        branchedHeader,
                        branchedBody,
                        null,
                        targetRepoOpts,
                    );
                    savedBranchIntegrity = savedBranch.integrity;
                    rollbacks.push(() => chatRepo.delete(handle, resolvedCharDir, newChatFile, targetRepoOpts));

                    for (const [ns, stateDoc] of Object.entries(copiedStates)) {
                        await chatRepo.setState(handle, resolvedCharDir, newChatFile, ns, stateDoc, targetRepoOpts);
                    }

                    if (groupMode) {
                        await groupRepo.save(handle, safeGroupId, updatedGroup);
                        rollbacks.push(() => groupRepo.save(handle, safeGroupId, prevGroupSnapshot));
                    }

                    const savedSource = await chatRepo.patch(
                        handle,
                        resolvedCharDir,
                        safeSourceName,
                        sourcePatchOps,
                        sourceChat.integrity || null,
                        sourceRepoOpts,
                    );
                    savedSourceIntegrity = savedSource.integrity;
                } catch (err) {
                    for (let i = rollbacks.length - 1; i >= 0; i--) {
                        try {
                            await rollbacks[i]();
                        } catch (rollbackErr) {
                            console.error('[chats] failed to roll back atomic branch step:', rollbackErr);
                        }
                    }
                    if (err instanceof PatchTestFailedError || err instanceof PatchMissingParentError) {
                        throw new ConflictError('source_changed', { path: err.path });
                    }
                    throwIfIntegrityConflict(err, sourceChat.integrity || '');
                }

                const branchTargetMeta = resolveChatTarget(
                    owner,
                    groupMode
                        ? { isGroup: true, groupId: newChatFile, parentGroupId: safeGroupId }
                        : { isGroup: false, charDir: resolvedCharDir, avatarUrl, fileName: newChatFile },
                );
                await afterChatWrite(owner, branchTargetMeta, {
                    header: branchedHeader,
                    body: branchedBody,
                    integrity: savedBranchIntegrity,
                    contextLabel: groupMode ? 'group/branch' : 'branch',
                    indexOverrides: groupMode
                        ? { group: safeGroupId }
                        : branchTargetMeta.indexOverrides,
                });

                const sourceTargetMeta = resolveChatTarget(
                    owner,
                    groupMode
                        ? { isGroup: true, groupId: safeSourceName, parentGroupId: safeGroupId }
                        : { isGroup: false, charDir: resolvedCharDir, avatarUrl, fileName: safeSourceName },
                );
                await afterChatWrite(owner, sourceTargetMeta, {
                    integrity: savedSourceIntegrity,
                    contextLabel: groupMode ? 'group/branch-source' : 'branch-source',
                    skipBackup: true,
                    indexOverrides: groupMode
                        ? { group: safeGroupId }
                        : sourceTargetMeta.indexOverrides,
                });

                return {
                    ok: true,
                    newChatFile,
                    updatedGroup,
                    sourceIntegrity: savedSourceIntegrity,
                    branchIntegrity: savedBranchIntegrity,
                    sourceMessageExtra: cloneJsonRecord(nextExtra),
                };
            }),
        ),
    );
}

/**
 * Atomically converts a solo character chat into a new group chat: creates a collision-safe
 * UUID group, converts non-user/non-system/non-narrator messages without `force_avatar`,
 * saves the converted group chat, copies chat state sidecars excluding `*__meta`, and copies
 * `tag_map[avatarUrl]` to `tag_map[group.id]` with full rollback on failure.
 *
 * @param {{ handle: string, directories?: object }} owner
 * @param {{
 *   avatarUrl: string,
 *   chatFile: string,
 *   groupName?: string,
 *   members?: string[],
 *   syncGate?: boolean,
 * }} options
 * @returns {Promise<{
 *   ok: true,
 *   group: object,
 *   chatId: string,
 *   settingsDelta: { operations: object[] },
 * }>}
 */
export async function convertSoloChatToGroup(
    owner,
    { avatarUrl, chatFile, groupName, members, syncGate = true } = {},
) {
    const handle = resolveHandle(owner);
    const rawAvatar = String(avatarUrl ?? '').trim();
    if (!rawAvatar || hasUnsafePathToken(rawAvatar)) {
        throw new ChatValidationError('invalid_target', 400);
    }

    const resolvedCharDir = resolveCharDirectory('', rawAvatar);
    const resolvedAvatarUrl = resolveIndexAvatar(resolvedCharDir, rawAvatar);

    const rawChatBase = stripJsonlExt(String(chatFile ?? '').trim());
    const safeChatName = sanitize(rawChatBase);
    if (!rawChatBase || !safeChatName || hasUnsafePathToken(safeChatName) || safeChatName !== rawChatBase) {
        throw new ChatValidationError('invalid_target', 400);
    }

    let resolvedMembers;
    if (members !== undefined && members !== null) {
        if (!Array.isArray(members) || members.length === 0 || members.some((m) => typeof m !== 'string' || !m.trim() || hasUnsafePathToken(m.trim()))) {
            throw new ChatValidationError('invalid_members', 400);
        }
        resolvedMembers = members.map((m) => m.trim());
    } else {
        resolvedMembers = [resolvedAvatarUrl];
    }

    if (groupName !== undefined && groupName !== null && typeof groupName !== 'string') {
        throw new ChatValidationError('invalid_group_name', 400);
    }

    let avatarPath = '';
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

    assertWritable();

    const engine = getStorageEngine();
    const lockFilePaths = avatarPath ? [avatarPath] : [];

    return withOptionalSyncGate(owner, syncGate, () =>
        withWorldReferenceOperation(engine, handle, () => {
            const runWithCharLocks = (fn) => (
                lockFilePaths.length > 0 ? withCharacterFileLocks(lockFilePaths, fn) : fn()
            );

            return runWithCharLocks(() =>
                withCompositeWorldMutation(engine, handle, [], async () => {
                    const chatRepo = getChatRepo();
                    const groupRepo = getGroupRepo();
                    const settingsRepo = getSettingsRepo();

                    const sourceChat = await chatRepo.get(handle, resolvedCharDir, safeChatName, { isGroup: false });
                    if (!sourceChat) {
                        throw new ChatValidationError('chat_not_found', 404);
                    }

                    let charName = (typeof sourceChat.header?.character_name === 'string'
                        && sourceChat.header.character_name.trim()
                        && sourceChat.header.character_name !== 'unused')
                        ? sourceChat.header.character_name.trim()
                        : resolvedCharDir;
                    let fav = false;

                    if (avatarPath) {
                        const cardPtr = await readCharacterChatPointer(owner, resolvedAvatarUrl);
                        if (cardPtr.exists && cardPtr.parsed) {
                            const rawCardName = cardPtr.parsed?.data?.name ?? cardPtr.parsed?.name;
                            if (typeof rawCardName === 'string' && rawCardName.trim()) {
                                charName = rawCardName.trim();
                            }
                            const rawFav = cardPtr.parsed?.data?.extensions?.fav ?? cardPtr.parsed?.fav;
                            fav = rawFav === true || rawFav === 'true';
                        }
                    }

                    let groupId = randomUUID();
                    while (await groupRepo.get(handle, groupId)) {
                        groupId = randomUUID();
                    }

                    const requestedGroupName = typeof groupName === 'string' ? groupName.trim() : '';
                    const resolvedGroupName = requestedGroupName
                        || await resolveUniqueGroupDisplayName(groupRepo, handle, `Group: ${charName}`);

                    let chatId = await resolveAvailableTargetName(chatRepo, handle, '', humanizedDateTime(), { isGroup: true });
                    while ((await chatRepo.listStateNamespaces(handle, '', chatId, { isGroup: true, groupId: chatId })).length > 0) {
                        chatId = await resolveAvailableTargetName(chatRepo, handle, '', `${humanizedDateTime()}-${randomUUID().slice(0, 6)}`, { isGroup: true });
                    }

                    const thumbnailUrl = `/thumbnail?type=avatar&file=${encodeURIComponent(resolvedAvatarUrl)}`;
                    const sourceBody = Array.isArray(sourceChat.body) ? sourceChat.body : [];
                    const convertedBody = cloneJsonRecord(sourceBody);
                    const genIdFirst = Date.now();

                    for (let index = 0; index < convertedBody.length; index++) {
                        const message = convertedBody[index];
                        if (!isPlainRecord(message)) {
                            continue;
                        }
                        if (message.is_user || message.is_system || message.extra?.type === 'narrator' || message.force_avatar !== undefined) {
                            continue;
                        }
                        if (!isPlainRecord(message.extra)) {
                            message.extra = {};
                        }
                        message.name = charName;
                        message.original_avatar = resolvedAvatarUrl;
                        message.force_avatar = thumbnailUrl;
                        message.extra.gen_id = genIdFirst + index;
                    }

                    const sourceMeta = isPlainRecord(sourceChat.header?.chat_metadata)
                        ? cloneJsonRecord(sourceChat.header.chat_metadata)
                        : {};
                    delete sourceMeta.main_chat;
                    delete sourceMeta.integrity;
                    const groupHeader = {
                        chat_metadata: sourceMeta,
                        user_name: 'unused',
                        character_name: 'unused',
                    };

                    const sourceNamespaces = await chatRepo.listStateNamespaces(
                        handle,
                        resolvedCharDir,
                        safeChatName,
                        { isGroup: false },
                    );
                    const namespacesToCopy = filterSidecarNamespaces(sourceNamespaces, CONVERT_TO_GROUP_SIDECAR_POLICY);
                    const copiedStates = {};
                    if (namespacesToCopy.length > 0) {
                        const batch = await chatRepo.getStateBatch(
                            handle,
                            resolvedCharDir,
                            safeChatName,
                            namespacesToCopy,
                            { isGroup: false },
                        );
                        for (const ns of namespacesToCopy) {
                            const doc = batch?.[ns];
                            if (doc !== null && doc !== undefined) {
                                copiedStates[ns] = cloneJsonRecord(doc);
                            }
                        }
                    }

                    const liveSettings = (await settingsRepo.get(handle)) ?? null;
                    const settingsOps = [];
                    if (
                        liveSettings
                        && isPlainRecord(liveSettings.tag_map)
                        && Object.prototype.hasOwnProperty.call(liveSettings.tag_map, resolvedAvatarUrl)
                    ) {
                        settingsOps.push({
                            op: 'add',
                            path: `/tag_map/${encodeJsonPointerSegment(groupId)}`,
                            value: cloneJsonRecord(liveSettings.tag_map[resolvedAvatarUrl]),
                        });
                    }

                    const now = Date.now();
                    const groupDoc = {
                        id: groupId,
                        name: resolvedGroupName,
                        members: resolvedMembers,
                        avatar_url: thumbnailUrl,
                        allow_self_responses: false,
                        activation_strategy: 0,
                        generation_mode: 0,
                        disabled_members: [],
                        fav,
                        chat_id: chatId,
                        chats: [chatId],
                        hideMutedSprites: false,
                        auto_mode_delay: 5,
                        generation_mode_join_prefix: '',
                        generation_mode_join_suffix: '',
                        date_added: now,
                    };

                    const rollbacks = [];
                    let savedGroupChatIntegrity = '';
                    try {
                        await groupRepo.save(handle, groupId, groupDoc);
                        rollbacks.push(() => groupRepo.delete(handle, groupId));

                        if (settingsOps.length > 0) {
                            const prevSettingsSnapshot = cloneJsonRecord(liveSettings);
                            await settingsRepo.patch(handle, settingsOps);
                            rollbacks.push(() => settingsRepo.save(handle, prevSettingsSnapshot));
                        }

                        const savedChat = await chatRepo.save(
                            handle,
                            '',
                            chatId,
                            groupHeader,
                            convertedBody,
                            null,
                            { isGroup: true, groupId: chatId },
                        );
                        savedGroupChatIntegrity = savedChat.integrity;
                        rollbacks.push(() => chatRepo.delete(handle, '', chatId, { isGroup: true, groupId: chatId }));

                        for (const [ns, stateDoc] of Object.entries(copiedStates)) {
                            await chatRepo.setState(handle, '', chatId, ns, stateDoc, { isGroup: true, groupId: chatId });
                        }
                    } catch (err) {
                        for (let i = rollbacks.length - 1; i >= 0; i--) {
                            try {
                                await rollbacks[i]();
                            } catch (rollbackErr) {
                                console.error('[chats] failed to roll back solo-to-group conversion step:', rollbackErr);
                            }
                        }
                        throw err;
                    }

                    const targetMeta = resolveChatTarget(owner, {
                        isGroup: true,
                        groupId: chatId,
                        parentGroupId: groupId,
                    });
                    await afterChatWrite(owner, targetMeta, {
                        header: groupHeader,
                        body: convertedBody,
                        integrity: savedGroupChatIntegrity,
                        contextLabel: 'group/convert',
                        indexOverrides: { group: groupId },
                    });

                    const returnedGroup = {
                        ...groupDoc,
                        create_date: new Date(now).toISOString(),
                        date_last_chat: now,
                        chat_size: estimateChatByteSize(groupHeader, convertedBody),
                    };

                    return {
                        ok: true,
                        group: returnedGroup,
                        chatId,
                        settingsDelta: { operations: settingsOps },
                    };
                }),
            );
        }),
    );
}
