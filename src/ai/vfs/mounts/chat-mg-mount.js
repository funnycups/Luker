import fs from 'node:fs';
import path from 'node:path';

import {
    LOG_VERSION,
    buildSwipeMapFromChat,
    computeTargetState,
    inferCommitTargetFromChat,
    normalizeLog,
    pruneInactiveCommitsAboveFloor,
} from '../../../../public/scripts/floor-state/core.js';
import { compare as diffJsonPatch } from '../../../../public/scripts/util/fast-json-patch.js';
import {
    deleteChatAtomic,
    deleteChatState,
    getChat,
    getChatState,
    getRecentChats,
    listChatStateNamespaces,
    renameChatAtomic,
    saveChat,
    setChatState,
} from '../../../chats/service.js';
import { getGroup, listGroups, saveGroupChatAndRegister } from '../../../groups/service.js';
import { getActivePersistedTasks } from '../../../luker-dispatch/chat-persistence.js';
import { getSettings } from '../../../settings/service.js';
import { ConflictError } from '../../../storage/errors.js';
import { getChatRepo } from '../../../storage/index.js';
import { stripJsonlExt } from '../../../storage/name-validation.js';
import { pinTrashEntry } from '../../../trash/service.js';
import {
    cachedVfsRead,
    cloneJson,
    encodeResourceSeg,
    formatJson,
    isPlainObject,
    makeDirStat,
    makeDirent,
    makeFileStat,
    normalizeVfsOwner,
    parseJsonWrite,
    recordVfsMutation,
    stripJsonSuffix,
    toUtf8String,
    vfsError,
    withVfsPersistentWrite,
} from '../path-utils.js';
import {
    readGroupMetadataSnapshot,
    writeGroupMetadataDirect as writeGroupDocDirect,
} from './groups-mount.js';

export { readGroupMetadataSnapshot };

const FLOOR_LOG_SUFFIX = '__floor_log';
const MG_NS = 'memory_graph';
const MG_META_NS = `${MG_NS}__meta`;

/**
 * Resolve active chat target and canonical chatKey from activeTabContext.
 * @param {object} ctx
 * @returns {{ target: object, chatKey: string } | null}
 */
export function resolveActiveChatBinding(ctx) {
    const tab = ctx.activeTabContext;
    if (!tab || !tab.chatId) return null;
    const chatName = String(tab.chatId).replace(/\.jsonl$/i, '').trim();
    if (!chatName) return null;
    if (tab.isGroup) {
        const groupId = String(tab.groupId || '').trim();
        if (!groupId) return null;
        return {
            target: { isGroup: true, id: chatName, fileName: chatName, parentGroupId: groupId },
            chatKey: `group:${groupId}/${chatName}`,
        };
    }
    const avatar = String(tab.characterAvatar || '').trim();
    if (!avatar) return null;
    const charDir = avatar.replace(/\.png$/i, '');
    return {
        target: { isGroup: false, avatarUrl: avatar, fileName: chatName },
        chatKey: `${charDir}/${chatName}`,
    };
}

/**
 * Reconstruct a chat target from a canonical `chatKey` (`<charDir>/<chat>` or `group:<groupId>/<chat>`).
 * @param {string} chatKey
 */
export function parseChatKey(chatKey) {
    const str = String(chatKey || '');
    const slashIdx = str.indexOf('/');
    if (slashIdx <= 0 || slashIdx === str.length - 1) {
        throw vfsError('EINVAL', `Invalid chatKey: ${chatKey}`);
    }
    const prefix = str.slice(0, slashIdx);
    const fileName = str.slice(slashIdx + 1);
    if (prefix.startsWith('group:')) {
        return {
            isGroup: true,
            id: fileName,
            fileName,
            parentGroupId: prefix.slice('group:'.length),
        };
    }
    return { isGroup: false, avatarUrl: `${prefix}.png`, fileName };
}

function requireActiveChatBinding(ctx, vfsPath) {
    const binding = resolveActiveChatBinding(ctx);
    if (!binding) {
        throw vfsError('ENOENT', `No active chat bound for ${vfsPath}`);
    }
    return binding;
}

async function loadChatDoc(owner, target, vfsPath) {
    const chat = await getChat(owner, target);
    if (!chat) {
        throw vfsError('ENOENT', `Chat not found for ${vfsPath}`);
    }
    return chat;
}

async function saveChatDoc(owner, target, header, body, { skipGate = false, registerIfNewGroup = false } = {}) {
    await withVfsPersistentWrite(owner, async () => {
        if (registerIfNewGroup && target.isGroup && target.parentGroupId) {
            await saveGroupChatAndRegister(owner, {
                id: target.fileName,
                chatData: [header, ...body],
                registerGroupId: target.parentGroupId,
                force: true,
                isNewChat: false,
                checkIntegrity: false,
                syncGate: false,
            });
            return;
        }
        await saveChat(owner, target, {
            chatData: [header, ...body],
            force: true,
            checkIntegrity: false,
            syncGate: false,
        });
    }, { skipGate });
}

// ────────────────────────── Group Metadata ──────────────────────────

function resolveActiveGroupId(ctx) {
    if (!ctx.activeTabContext?.isGroup) return null;
    const groupId = String(ctx.activeTabContext?.groupId || '').trim();
    return groupId || null;
}

export async function writeGroupMetadataDirect(ctx, groupId, nextGroup, {
    vfsPath = '/chat/group.json',
    allowCreate = false,
    skipLedger = false,
    skipGate = false,
} = {}) {
    await writeGroupDocDirect(ctx, groupId, nextGroup, { vfsPath, allowCreate, skipLedger, skipGate });
}

// ────────────────────────── Chat Metadata & Floors ──────────────────────────

export async function readChatMetadataSnapshot(owner, target) {
    const chat = await getChat(owner, target);
    if (!chat) return { existed: false, kind: 'json', value: null };
    return {
        existed: true,
        kind: 'json',
        value: cloneJson(isPlainObject(chat.header?.chat_metadata) ? chat.header.chat_metadata : {}),
    };
}

export async function writeChatMetadataDirect(ctx, target, chatKey, nextMeta, {
    vfsPath = '/chat/metadata.json',
    allowCreate = false,
    skipLedger = false,
    skipGate = false,
} = {}) {
    if (!isPlainObject(nextMeta)) {
        throw vfsError('EINVAL', 'Chat metadata must be a JSON object');
    }
    const existing = await getChat(ctx.owner, target);
    if (!existing && !allowCreate) {
        throw vfsError('ENOENT', `Chat not found for ${vfsPath}`);
    }
    const chat = existing || { header: { chat_metadata: {} }, body: [] };
    const beforeSnapshot = existing
        ? {
            existed: true,
            kind: 'json',
            value: cloneJson(isPlainObject(chat.header?.chat_metadata) ? chat.header.chat_metadata : {}),
        }
        : { existed: false, kind: 'json', value: null };
    const nextHeader = {
        ...(isPlainObject(chat.header) ? cloneJson(chat.header) : {}),
        chat_metadata: cloneJson(nextMeta),
    };
    await saveChatDoc(ctx.owner, target, nextHeader, chat.body || [], {
        skipGate,
        registerIfNewGroup: !existing && Boolean(target.isGroup),
    });
    const afterSnapshot = await readChatMetadataSnapshot(ctx.owner, target);
    await recordVfsMutation(ctx, {
        resourceId: `chat_meta:${encodeResourceSeg(chatKey)}`,
        path: vfsPath,
        label: `Chat Metadata (${chatKey})`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: 'chat', target: { chatKey }, action: existing ? 'write' : 'create' },
        skipLedger,
    });
    if (!existing && target.isGroup && target.parentGroupId && typeof ctx.onMutated === 'function') {
        await ctx.onMutated({ domain: 'group', target: target.parentGroupId, action: 'write' });
    }
}

export async function deleteChatForRevert(ctx, target, chatKey, { skipGate = true } = {}) {
    const existing = await getChat(ctx.owner, target);
    if (!existing) return;
    assertNoActiveChatGeneration(ctx.owner, target, `/chats/${chatKey}`);
    await ctx.beforeSettingsWrite?.();
    let result;
    await withVfsPersistentWrite(ctx.owner, async () => {
        result = await deleteChatAtomic(ctx.owner, {
            isGroup: Boolean(target.isGroup),
            avatarUrl: target.isGroup ? '' : target.avatarUrl,
            groupId: target.isGroup ? target.parentGroupId : '',
            chatFile: target.fileName,
            selectFallbackChat: false,
            undoable: false,
            syncGate: false,
        });
    }, { skipGate });
    const settingsChanged = Array.isArray(result?.settingsDelta?.operations) && result.settingsDelta.operations.length > 0;
    if (typeof ctx.onMutated === 'function') {
        await ctx.onMutated({
            domain: 'chat',
            target: { chatKey },
            action: 'delete',
            ...(settingsChanged ? { settingsChanged: true } : {}),
        });
        if (target.isGroup && target.parentGroupId) {
            await ctx.onMutated({ domain: 'group', target: target.parentGroupId, action: 'write' });
        }
    }
}

export async function renameChatForRevert(ctx, currentChatKey, targetChatKey, { skipGate = true } = {}) {
    if (currentChatKey === targetChatKey) return;
    const currentTarget = parseChatKey(currentChatKey);
    const nextTarget = parseChatKey(targetChatKey);
    if (Boolean(currentTarget.isGroup) !== Boolean(nextTarget.isGroup)) {
        throw vfsError('EINVAL', 'Cannot revert chat rename across solo/group boundaries');
    }
    assertNoActiveChatGeneration(ctx.owner, currentTarget, `/chats/${currentChatKey}`);
    let renameRes;
    await withVfsPersistentWrite(ctx.owner, async () => {
        renameRes = await renameChatAtomic(ctx.owner, {
            isGroup: Boolean(currentTarget.isGroup),
            avatarUrl: currentTarget.isGroup ? '' : currentTarget.avatarUrl,
            groupId: currentTarget.isGroup ? currentTarget.parentGroupId : '',
            oldFileName: currentTarget.fileName,
            newFileName: nextTarget.fileName,
            syncGate: false,
        });
    }, { skipGate });
    if (typeof ctx.onMutated === 'function') {
        await ctx.onMutated({
            domain: 'chat',
            target: { chatKey: targetChatKey, oldChatKey: currentChatKey },
            action: 'rename',
        });
        if (renameRes?.updatedGroup && currentTarget.parentGroupId) {
            await ctx.onMutated({ domain: 'group', target: currentTarget.parentGroupId, action: 'write' });
        }
        if (renameRes?.updatedCharacterChat && currentTarget.avatarUrl) {
            await ctx.onMutated({ domain: 'character', target: currentTarget.avatarUrl, action: 'write' });
        }
    }
}

export async function readChatFloorSnapshot(owner, target, floorIndex) {
    const chat = await getChat(owner, target);
    const body = Array.isArray(chat?.body) ? chat.body : [];
    if (!chat || floorIndex < 0 || floorIndex >= body.length) {
        return { existed: false, kind: 'json', value: null };
    }
    return { existed: true, kind: 'json', value: cloneJson(body[floorIndex]) };
}

export function hasActiveChatGeneration(owner, target) {
    if (!owner?.handle || !target) return false;
    const persistTarget = target.isGroup
        ? { kind: 'group', id: target.fileName }
        : { avatar_url: target.avatarUrl, file_name: target.fileName };
    const activeTasks = getActivePersistedTasks({ user: { profile: { handle: owner.handle } } }, persistTarget);
    return Array.isArray(activeTasks) && activeTasks.length > 0;
}

function assertNoActiveChatGeneration(owner, target, vfsPath) {
    if (!owner?.handle || !target) return;
    const persistTarget = target.isGroup
        ? { kind: 'group', id: target.fileName }
        : { avatar_url: target.avatarUrl, file_name: target.fileName };
    const activeTasks = getActivePersistedTasks({ user: { profile: { handle: owner.handle } } }, persistTarget);
    if (Array.isArray(activeTasks) && activeTasks.length > 0) {
        throw new ConflictError(
            `Cannot mutate ${vfsPath} while a main-chat generation is active for this chat`,
            { code: 'generation_in_flight', details: { activeTaskIds: activeTasks.map(t => t.id) } },
        );
    }
}

export async function writeChatFloorDirect(ctx, target, chatKey, floorIndex, nextMessage, {
    vfsPath = `/chat/floors/${floorIndex}.json`,
    allowCreate = false,
    skipLedger = false,
    skipGate = false,
} = {}) {
    if (!isPlainObject(nextMessage)) {
        throw vfsError('EINVAL', `Chat floor ${floorIndex} must be a JSON object`);
    }
    assertNoActiveChatGeneration(ctx.owner, target, vfsPath);
    const existing = await getChat(ctx.owner, target);
    if (!existing && !allowCreate) {
        throw vfsError('ENOENT', `Chat not found for ${vfsPath}`);
    }
    const chat = existing || { header: { chat_metadata: {} }, body: [] };
    const body = Array.isArray(chat.body) ? cloneJson(chat.body) : [];
    if (!Number.isInteger(floorIndex) || floorIndex < 0 || floorIndex > body.length) {
        throw vfsError('EINVAL', `Floor index ${floorIndex} out of bounds (chat has ${body.length} floors)`);
    }
    const existed = floorIndex < body.length;
    const beforeSnapshot = existed
        ? { existed: true, kind: 'json', value: cloneJson(body[floorIndex]) }
        : { existed: false, kind: 'json', value: null };
    body[floorIndex] = cloneJson(nextMessage);
    await saveChatDoc(ctx.owner, target, chat.header || { chat_metadata: {} }, body, {
        skipGate,
        registerIfNewGroup: !existing && Boolean(target.isGroup),
    });
    if (!existing) {
        const metaPath = vfsPath.replace(/\/floors\/\d+\.json$/, '/metadata.json');
        await recordVfsMutation(ctx, {
            resourceId: `chat_meta:${encodeResourceSeg(chatKey)}`,
            path: metaPath,
            label: `Chat Metadata (${chatKey})`,
            kind: 'json',
            beforeSnapshot: { existed: false, kind: 'json', value: null },
            afterSnapshot: { existed: true, kind: 'json', value: {} },
            event: null,
            skipLedger,
        });
    }
    const afterSnapshot = await readChatFloorSnapshot(ctx.owner, target, floorIndex);
    await recordVfsMutation(ctx, {
        resourceId: `chat_floor:${encodeResourceSeg(chatKey)}#${floorIndex}`,
        path: vfsPath,
        label: `Chat Floor #${floorIndex} (${chatKey})`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: 'chat', target: { chatKey }, action: existed ? 'write' : 'create' },
        skipLedger,
    });
    if (!existing && target.isGroup && target.parentGroupId && typeof ctx.onMutated === 'function') {
        await ctx.onMutated({ domain: 'group', target: target.parentGroupId, action: 'write' });
    }
}

export async function deleteChatFloorDirect(ctx, target, chatKey, floorIndex, {
    baseFloorsPath = '/chat/floors',
    skipLedger = false,
    skipGate = false,
} = {}) {
    const vfsPath = `${baseFloorsPath}/${floorIndex}.json`;
    assertNoActiveChatGeneration(ctx.owner, target, vfsPath);
    const chat = await loadChatDoc(ctx.owner, target, vfsPath);
    const beforeBody = Array.isArray(chat.body) ? cloneJson(chat.body) : [];
    if (!Number.isInteger(floorIndex) || floorIndex < 0 || floorIndex >= beforeBody.length) {
        throw vfsError('ENOENT', `Chat floor not found: ${vfsPath}`);
    }
    const nextBody = beforeBody.slice();
    nextBody.splice(floorIndex, 1);
    await saveChatDoc(ctx.owner, target, chat.header || { chat_metadata: {} }, nextBody, { skipGate });

    const lastIdx = beforeBody.length - 1;
    for (let idx = floorIndex; idx <= lastIdx; idx += 1) {
        const isDeletedTail = idx === lastIdx;
        await recordVfsMutation(ctx, {
            resourceId: `chat_floor:${encodeResourceSeg(chatKey)}#${idx}`,
            path: `${baseFloorsPath}/${idx}.json`,
            label: `Chat Floor #${idx} (${chatKey})`,
            kind: 'json',
            beforeSnapshot: { existed: true, kind: 'json', value: cloneJson(beforeBody[idx]) },
            afterSnapshot: isDeletedTail
                ? { existed: false, kind: 'json', value: null }
                : { existed: true, kind: 'json', value: cloneJson(nextBody[idx]) },
            event: idx === lastIdx ? { domain: 'chat', target: { chatKey }, action: 'delete' } : null,
            skipLedger,
        });
    }
}

function parseFloorsJsonlContent(content, vfsPath) {
    const raw = toUtf8String(content);
    if (!raw || !raw.trim()) {
        return [];
    }
    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    const messages = [];
    for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
        const line = lines[lineNo].trim();
        if (!line) continue;
        let parsed;
        try {
            parsed = JSON.parse(line);
        } catch (err) {
            throw vfsError('EINVAL', `Invalid JSON on line ${lineNo + 1} of ${vfsPath}: ${err.message}`);
        }
        if (!isPlainObject(parsed)) {
            throw vfsError('EINVAL', `Line ${lineNo + 1} of ${vfsPath} must be a JSON object`);
        }
        const msg = cloneJson(parsed);
        if (Object.prototype.hasOwnProperty.call(msg, 'index') && Number.isInteger(msg.index)) {
            delete msg.index;
        }
        messages.push(msg);
    }
    return messages;
}

export async function writeChatFloorsJsonlDirect(ctx, target, chatKey, content, {
    basePath = '/chat',
    allowCreate = false,
    skipLedger = false,
    skipGate = false,
} = {}) {
    const vfsPath = `${basePath}/floors.jsonl`;
    assertNoActiveChatGeneration(ctx.owner, target, vfsPath);
    const nextBody = parseFloorsJsonlContent(content, vfsPath);
    const existing = await getChat(ctx.owner, target);
    if (!existing && !allowCreate) {
        throw vfsError('ENOENT', `Chat not found for ${vfsPath}`);
    }
    const chat = existing || { header: { chat_metadata: {} }, body: [] };
    const beforeBody = Array.isArray(chat.body) ? cloneJson(chat.body) : [];
    await saveChatDoc(ctx.owner, target, chat.header || { chat_metadata: {} }, nextBody, {
        skipGate,
        registerIfNewGroup: !existing && Boolean(target.isGroup),
    });

    if (!existing) {
        await recordVfsMutation(ctx, {
            resourceId: `chat_meta:${encodeResourceSeg(chatKey)}`,
            path: `${basePath}/metadata.json`,
            label: `Chat Metadata (${chatKey})`,
            kind: 'json',
            beforeSnapshot: { existed: false, kind: 'json', value: null },
            afterSnapshot: { existed: true, kind: 'json', value: {} },
            event: null,
            skipLedger,
        });
    }

    const maxLen = Math.max(beforeBody.length, nextBody.length);
    let recordedAny = false;
    for (let idx = 0; idx < maxLen; idx += 1) {
        const hadBefore = idx < beforeBody.length;
        const hasAfter = idx < nextBody.length;
        if (hadBefore && hasAfter && JSON.stringify(beforeBody[idx]) === JSON.stringify(nextBody[idx])) {
            continue;
        }
        recordedAny = true;
        await recordVfsMutation(ctx, {
            resourceId: `chat_floor:${encodeResourceSeg(chatKey)}#${idx}`,
            path: `${basePath}/floors/${idx}.json`,
            label: `Chat Floor #${idx} (${chatKey})`,
            kind: 'json',
            beforeSnapshot: hadBefore
                ? { existed: true, kind: 'json', value: cloneJson(beforeBody[idx]) }
                : { existed: false, kind: 'json', value: null },
            afterSnapshot: hasAfter
                ? { existed: true, kind: 'json', value: cloneJson(nextBody[idx]) }
                : { existed: false, kind: 'json', value: null },
            skipLedger,
        });
    }

    if ((recordedAny || !existing) && typeof ctx.onMutated === 'function') {
        await ctx.onMutated({
            domain: 'chat',
            target: { chatKey },
            action: existing ? 'write' : 'create',
        });
        if (!existing && target.isGroup && target.parentGroupId) {
            await ctx.onMutated({ domain: 'group', target: target.parentGroupId, action: 'write' });
        }
    }
}

// ────────────────────────── Plain Chat State ──────────────────────────

export async function readPlainChatStateSnapshot(owner, target, namespace) {
    const value = await getChatState(owner, target, namespace);
    if (value == null) return { existed: false, kind: 'json', value: null };
    return { existed: true, kind: 'json', value: cloneJson(value) };
}

export async function writePlainChatStateDirect(ctx, target, chatKey, namespace, data, { skipLedger = false, skipGate = false } = {}) {
    if (namespace.endsWith(FLOOR_LOG_SUFFIX)) {
        throw vfsError('EINVAL', `Cannot write floor-state backing log directly via /chat/state/${namespace}.json`);
    }
    if (!isPlainObject(data)) {
        throw vfsError('EINVAL', `Chat state must be a JSON object: /chat/state/${namespace}.json`);
    }
    const floorLog = await getChatState(ctx.owner, target, `${namespace}${FLOOR_LOG_SUFFIX}`);
    if (floorLog != null) {
        throw vfsError(
            'EINVAL',
            `Namespace "${namespace}" is managed by floor-state (${namespace}${FLOOR_LOG_SUFFIX} exists); write to /chat/floor-state/${namespace}.json instead`,
        );
    }
    const beforeSnapshot = await readPlainChatStateSnapshot(ctx.owner, target, namespace);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await setChatState(ctx.owner, target, { namespace, data: cloneJson(data), syncGate: false });
    }, { skipGate });
    const afterSnapshot = await readPlainChatStateSnapshot(ctx.owner, target, namespace);
    await recordVfsMutation(ctx, {
        resourceId: `state:chat:${encodeResourceSeg(chatKey)}#${encodeResourceSeg(namespace)}`,
        path: `/chat/state/${namespace}.json`,
        label: `Chat State ${chatKey}#${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: 'chat_state', target: { chatKey, namespace }, action: beforeSnapshot.existed ? 'write' : 'create' },
        skipLedger,
    });
}

export async function deletePlainChatStateDirect(ctx, target, chatKey, namespace, { skipLedger = false, skipGate = false } = {}) {
    if (namespace.endsWith(FLOOR_LOG_SUFFIX)) {
        throw vfsError('EINVAL', `Cannot delete floor-state backing log directly via /chat/state/${namespace}.json`);
    }
    const floorLog = await getChatState(ctx.owner, target, `${namespace}${FLOOR_LOG_SUFFIX}`);
    if (floorLog != null) {
        throw vfsError(
            'EINVAL',
            `Namespace "${namespace}" is managed by floor-state; delete via /chat/floor-state/${namespace}.json instead`,
        );
    }
    const beforeSnapshot = await readPlainChatStateSnapshot(ctx.owner, target, namespace);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Chat state not found: /chat/state/${namespace}.json`);
    }
    await withVfsPersistentWrite(ctx.owner, async () => {
        await deleteChatState(ctx.owner, target, namespace, { syncGate: false });
    }, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `state:chat:${encodeResourceSeg(chatKey)}#${encodeResourceSeg(namespace)}`,
        path: `/chat/state/${namespace}.json`,
        label: `Chat State ${chatKey}#${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: { domain: 'chat_state', target: { chatKey, namespace }, action: 'delete' },
        skipLedger,
    });
}

// ────────────────────────── Floor State (Single-Write Log-Only) ──────────────────────────

async function replayFloorState(owner, target, namespace, chatBody) {
    const rawLog = await getChatState(owner, target, `${namespace}${FLOOR_LOG_SUFFIX}`);
    if (rawLog == null) {
        return { existed: false, log: { version: LOG_VERSION, commits: [] }, state: null };
    }
    const log = normalizeLog(rawLog);
    const swipeMap = buildSwipeMapFromChat(Array.isArray(chatBody) ? chatBody : []);
    const state = computeTargetState(log.commits, swipeMap);
    return { existed: true, log, state: cloneJson(state) };
}

function resolvePreTurnChatBody(ctx, chatKey, liveBody) {
    const baseBody = Array.isArray(liveBody) ? liveBody : [];
    if (!ctx?.turnLedger || !ctx?.turnId || typeof ctx.turnLedger.listActiveTurnMutationsByPrefix !== 'function') {
        return baseBody;
    }
    const prefix = `chat_floor:${encodeResourceSeg(chatKey)}#`;
    const floorMutations = ctx.turnLedger.listActiveTurnMutationsByPrefix(ctx.owner, {
        turnId: ctx.turnId,
        prefix,
    });
    if (!Array.isArray(floorMutations) || floorMutations.length === 0) {
        return baseBody;
    }
    const byIndex = new Map();
    for (let i = 0; i < baseBody.length; i += 1) {
        byIndex.set(i, baseBody[i]);
    }
    for (const item of floorMutations) {
        const idx = Number(String(item.resourceId).slice(prefix.length));
        if (!Number.isInteger(idx) || idx < 0) continue;
        if (item.beforeSnapshot?.existed) {
            byIndex.set(idx, item.beforeSnapshot.value);
        } else {
            byIndex.delete(idx);
        }
    }
    const maxIdx = byIndex.size === 0 ? -1 : Math.max(...byIndex.keys());
    const reconstructed = [];
    for (let i = 0; i <= maxIdx; i += 1) {
        if (byIndex.has(i)) {
            reconstructed.push(byIndex.get(i));
        }
    }
    return reconstructed;
}

export async function readFloorStateSnapshotForVfs(owner, target, namespace) {
    const chat = await getChat(owner, target);
    const replayed = await replayFloorState(owner, target, namespace, chat?.body || []);
    if (!replayed.existed) {
        return { existed: false, kind: 'json', value: null };
    }
    return { existed: true, kind: 'json', value: replayed.state };
}

async function appendFloorStateCommit(owner, target, namespace, chatBody, nextState, { skipGate = false } = {}) {
    if (!Array.isArray(chatBody) || chatBody.length === 0) {
        throw vfsError('EINVAL', 'Floor state requires at least one chat message floor');
    }
    const replayed = await replayFloorState(owner, target, namespace, chatBody);
    const prevState = replayed.existed && isPlainObject(replayed.state) ? replayed.state : {};
    const swipeMap = buildSwipeMapFromChat(chatBody);
    const commitTarget = inferCommitTargetFromChat(chatBody);
    if (!commitTarget) {
        throw vfsError('EINVAL', 'Floor state requires at least one chat message floor');
    }

    const patches = diffJsonPatch(prevState, nextState);
    let nextLog;
    if (patches.length > 0) {
        const pruned = pruneInactiveCommitsAboveFloor(replayed.log.commits, commitTarget.floor, swipeMap);
        nextLog = {
            version: LOG_VERSION,
            commits: [
                ...pruned,
                {
                    floor: commitTarget.floor,
                    swipeId: commitTarget.swipeId,
                    patches,
                },
            ],
        };
    } else if (!replayed.existed) {
        nextLog = {
            version: LOG_VERSION,
            commits: [
                {
                    floor: commitTarget.floor,
                    swipeId: commitTarget.swipeId,
                    patches: [{ op: 'replace', path: '', value: cloneJson(nextState) }],
                },
            ],
        };
    } else {
        nextLog = replayed.log;
    }

    // Single-write log-only contract: write strictly to <ns>__floor_log, never <ns>
    await withVfsPersistentWrite(owner, async () => {
        await setChatState(owner, target, {
            namespace: `${namespace}${FLOOR_LOG_SUFFIX}`,
            data: nextLog,
            syncGate: false,
        });
    }, { skipGate });

    return {
        beforeExisted: replayed.existed,
        beforeValue: replayed.existed ? prevState : null,
        afterValue: computeTargetState(nextLog.commits, swipeMap),
    };
}

export async function writeFloorStateDirect(ctx, target, chatKey, namespace, nextState, { skipLedger = false, skipGate = false } = {}) {
    if (namespace.endsWith(FLOOR_LOG_SUFFIX)) {
        throw vfsError('EINVAL', `Floor state namespace must not include "${FLOOR_LOG_SUFFIX}" suffix`);
    }
    if (!isPlainObject(nextState)) {
        throw vfsError('EINVAL', `Floor state must be a JSON object: /chat/floor-state/${namespace}.json`);
    }
    const chat = await loadChatDoc(ctx.owner, target, `/chat/floor-state/${namespace}.json`);
    const preTurnBody = resolvePreTurnChatBody(ctx, chatKey, chat.body || []);
    const preTurnReplayed = await replayFloorState(ctx.owner, target, namespace, preTurnBody);
    const { beforeExisted, afterValue } = await appendFloorStateCommit(
        ctx.owner,
        target,
        namespace,
        chat.body || [],
        cloneJson(nextState),
        { skipGate },
    );
    await recordVfsMutation(ctx, {
        resourceId: `floor_state:${encodeResourceSeg(chatKey)}#${encodeResourceSeg(namespace)}`,
        path: `/chat/floor-state/${namespace}.json`,
        label: `Floor State ${chatKey}#${namespace}`,
        kind: 'json',
        beforeSnapshot: preTurnReplayed.existed
            ? { existed: true, kind: 'json', value: preTurnReplayed.state }
            : { existed: false, kind: 'json', value: null },
        afterSnapshot: { existed: true, kind: 'json', value: cloneJson(afterValue) },
        event: { domain: 'floor_state', target: { chatKey, namespace }, action: beforeExisted ? 'write' : 'create' },
        skipLedger,
    });
}

export async function deleteFloorStateDirect(ctx, target, chatKey, namespace, { skipLedger = false, skipGate = false } = {}) {
    const chat = await getChat(ctx.owner, target);
    const preTurnBody = resolvePreTurnChatBody(ctx, chatKey, chat?.body || []);
    const preTurnReplayed = await replayFloorState(ctx.owner, target, namespace, preTurnBody);
    if (!preTurnReplayed.existed) {
        throw vfsError('ENOENT', `Floor state not found: /chat/floor-state/${namespace}.json`);
    }
    const beforeSnapshot = { existed: true, kind: 'json', value: preTurnReplayed.state };
    await withVfsPersistentWrite(ctx.owner, async () => {
        await deleteChatState(ctx.owner, target, `${namespace}${FLOOR_LOG_SUFFIX}`, { syncGate: false });
    }, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `floor_state:${encodeResourceSeg(chatKey)}#${encodeResourceSeg(namespace)}`,
        path: `/chat/floor-state/${namespace}.json`,
        label: `Floor State ${chatKey}#${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: { domain: 'floor_state', target: { chatKey, namespace }, action: 'delete' },
        skipLedger,
    });
}

// ────────────────────────── Memory Graph Helpers ──────────────────────────

function normalizeMgPayload(raw, prevPayload = null) {
    const nodes = isPlainObject(raw?.nodes) ? cloneJson(raw.nodes) : {};
    const edges = Array.isArray(raw?.edges) ? cloneJson(raw.edges) : [];

    let nodeSeq = Math.max(0, Math.floor(Number(raw?.nodeSeq || 0)), Math.floor(Number(prevPayload?.nodeSeq || 0)));
    let seqCounter = Math.max(0, Math.floor(Number(raw?.seqCounter || 0)), Math.floor(Number(prevPayload?.seqCounter || 0)));
    let appliedSeqTo = Math.max(0, Math.floor(Number(raw?.appliedSeqTo || 0)), Math.floor(Number(prevPayload?.appliedSeqTo || 0)));
    let loggedSeqTo = Math.max(0, Math.floor(Number(raw?.loggedSeqTo || 0)), Math.floor(Number(prevPayload?.loggedSeqTo || 0)), appliedSeqTo);

    for (const [id, node] of Object.entries(nodes)) {
        if (!isPlainObject(node)) continue;
        const nNum = Number(String(id).replace(/^n_/, ''));
        if (Number.isFinite(nNum)) {
            nodeSeq = Math.max(nodeSeq, Math.floor(nNum));
        }
        const nSeqTo = Number(node.seqTo);
        if (Number.isFinite(nSeqTo)) {
            seqCounter = Math.max(seqCounter, Math.floor(nSeqTo));
        }
    }
    seqCounter = Math.max(seqCounter, loggedSeqTo, appliedSeqTo);

    return {
        nodes,
        edges,
        nodeSeq,
        seqCounter,
        appliedSeqTo,
        loggedSeqTo,
        coveredAssistantSeq: appliedSeqTo,
    };
}

async function readMgStore(owner, target, chatBody) {
    const replayed = await replayFloorState(owner, target, MG_NS, chatBody);
    const meta = await getChatState(owner, target, MG_META_NS);
    return {
        existed: replayed.existed,
        payload: normalizeMgPayload(replayed.state || {}),
        meta: isPlainObject(meta) ? cloneJson(meta) : null,
    };
}

export async function readMgNodeSnapshot(owner, target, nodeId) {
    const chat = await getChat(owner, target);
    const { payload } = await readMgStore(owner, target, chat?.body || []);
    const node = payload.nodes[nodeId];
    if (!node) return { existed: false, kind: 'json', value: null };
    return { existed: true, kind: 'json', value: cloneJson(node) };
}

export async function readMgEdgesSnapshot(owner, target) {
    const chat = await getChat(owner, target);
    const { existed, payload } = await readMgStore(owner, target, chat?.body || []);
    if (!existed) return { existed: false, kind: 'json', value: null };
    return { existed: true, kind: 'json', value: cloneJson(payload.edges) };
}

export async function writeMgNodeDirect(ctx, target, chatKey, nodeId, rawNode, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(rawNode)) {
        throw vfsError('EINVAL', `Memory graph node ${nodeId} must be a JSON object`);
    }
    if (rawNode.id !== undefined && String(rawNode.id) !== nodeId) {
        throw vfsError('EINVAL', `Memory graph node id "${rawNode.id}" does not match filename "${nodeId}"`);
    }
    const chat = await loadChatDoc(ctx.owner, target, `/memory-graph/nodes/${nodeId}.json`);
    const preTurnBody = resolvePreTurnChatBody(ctx, chatKey, chat.body || []);
    const { payload: t0Payload } = await readMgStore(ctx.owner, target, preTurnBody);
    const { payload: prevPayload } = await readMgStore(ctx.owner, target, chat.body || []);
    const t0Node = t0Payload.nodes[nodeId];
    const prevNode = prevPayload.nodes[nodeId];
    const beforeSnapshot = t0Node
        ? { existed: true, kind: 'json', value: cloneJson(t0Node) }
        : { existed: false, kind: 'json', value: null };

    const nextNode = {
        ...cloneJson(rawNode),
        id: nodeId,
    };
    const nextPayload = normalizeMgPayload({
        ...prevPayload,
        nodes: {
            ...prevPayload.nodes,
            [nodeId]: nextNode,
        },
    }, prevPayload);

    await appendFloorStateCommit(ctx.owner, target, MG_NS, chat.body || [], nextPayload, { skipGate });

    const afterSnapshot = await readMgNodeSnapshot(ctx.owner, target, nodeId);
    await recordVfsMutation(ctx, {
        resourceId: `mg_node:${encodeResourceSeg(chatKey)}#${encodeResourceSeg(nodeId)}`,
        path: `/memory-graph/nodes/${nodeId}.json`,
        label: `Memory Graph Node ${nodeId}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'memory_graph',
            target: { chatKey },
            action: prevNode ? 'write' : 'create',
            meta: { upsertedNodeIds: [nodeId], deletedNodeIds: [] },
        },
        skipLedger,
    });
}

export async function deleteMgNodeDirect(ctx, target, chatKey, nodeId, { skipLedger = false, skipGate = false } = {}) {
    const chat = await loadChatDoc(ctx.owner, target, `/memory-graph/nodes/${nodeId}.json`);
    const preTurnBody = resolvePreTurnChatBody(ctx, chatKey, chat.body || []);
    const { existed: t0Existed, payload: t0Payload } = await readMgStore(ctx.owner, target, preTurnBody);
    const { payload: prevPayload } = await readMgStore(ctx.owner, target, chat.body || []);
    const prevNode = prevPayload.nodes[nodeId];
    if (!prevNode) {
        throw vfsError('ENOENT', `Memory graph node not found: /memory-graph/nodes/${nodeId}.json`);
    }
    const t0Node = t0Payload.nodes[nodeId];
    const beforeSnapshot = t0Node
        ? { existed: true, kind: 'json', value: cloneJson(t0Node) }
        : { existed: false, kind: 'json', value: null };
    const beforeEdges = cloneJson(prevPayload.edges);

    const nextNodes = { ...prevPayload.nodes };
    delete nextNodes[nodeId];
    const nextEdges = prevPayload.edges.filter(e => e && e.from !== nodeId && e.to !== nodeId && e.source !== nodeId && e.target !== nodeId);
    const edgesChanged = nextEdges.length !== beforeEdges.length;

    const nextPayload = normalizeMgPayload({
        ...prevPayload,
        nodes: nextNodes,
        edges: nextEdges,
    }, prevPayload);

    await appendFloorStateCommit(ctx.owner, target, MG_NS, chat.body || [], nextPayload, { skipGate });

    // Record cascaded edge removal BEFORE node deletion so reverse-order revert restores node first, then its edges.
    if (edgesChanged) {
        await recordVfsMutation(ctx, {
            resourceId: `mg_edges:${encodeResourceSeg(chatKey)}`,
            path: '/memory-graph/edges.json',
            label: `Memory Graph Edges (${chatKey})`,
            kind: 'json',
            beforeSnapshot: t0Existed
                ? { existed: true, kind: 'json', value: cloneJson(t0Payload.edges) }
                : { existed: false, kind: 'json', value: null },
            afterSnapshot: { existed: true, kind: 'json', value: cloneJson(nextEdges) },
            skipLedger,
        });
    }

    await recordVfsMutation(ctx, {
        resourceId: `mg_node:${encodeResourceSeg(chatKey)}#${encodeResourceSeg(nodeId)}`,
        path: `/memory-graph/nodes/${nodeId}.json`,
        label: `Memory Graph Node ${nodeId}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: {
            domain: 'memory_graph',
            target: { chatKey },
            action: 'delete',
            meta: { upsertedNodeIds: [], deletedNodeIds: [nodeId] },
        },
        skipLedger,
    });
}

export async function writeMgEdgesDirect(ctx, target, chatKey, rawEdges, { skipLedger = false, skipGate = false } = {}) {
    if (!Array.isArray(rawEdges)) {
        throw vfsError('EINVAL', 'Memory graph edges.json must be a JSON array');
    }
    for (const edge of rawEdges) {
        if (!isPlainObject(edge)) {
            throw vfsError('EINVAL', 'Every memory graph edge must be a JSON object');
        }
        const hasEndpoints = (typeof edge.from === 'string' && typeof edge.to === 'string')
            || (typeof edge.source === 'string' && typeof edge.target === 'string');
        if (!hasEndpoints) {
            throw vfsError('EINVAL', 'Memory graph edges must define from/to or source/target node IDs');
        }
    }
    const chat = await loadChatDoc(ctx.owner, target, '/memory-graph/edges.json');
    const preTurnBody = resolvePreTurnChatBody(ctx, chatKey, chat.body || []);
    const { existed: t0Existed, payload: t0Payload } = await readMgStore(ctx.owner, target, preTurnBody);
    const { payload: prevPayload } = await readMgStore(ctx.owner, target, chat.body || []);
    const beforeSnapshot = t0Existed
        ? { existed: true, kind: 'json', value: cloneJson(t0Payload.edges) }
        : { existed: false, kind: 'json', value: null };

    const nextPayload = normalizeMgPayload({
        ...prevPayload,
        edges: cloneJson(rawEdges),
    }, prevPayload);

    await appendFloorStateCommit(ctx.owner, target, MG_NS, chat.body || [], nextPayload, { skipGate });

    const afterSnapshot = await readMgEdgesSnapshot(ctx.owner, target);
    await recordVfsMutation(ctx, {
        resourceId: `mg_edges:${encodeResourceSeg(chatKey)}`,
        path: '/memory-graph/edges.json',
        label: `Memory Graph Edges (${chatKey})`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'memory_graph',
            target: { chatKey },
            action: 'write',
            meta: { upsertedNodeIds: [], deletedNodeIds: [] },
        },
        skipLedger,
    });
}

export async function deleteMgStoreIfEmptyDirect(ctx, target, chatKey, { skipGate = true } = {}) {
    const chat = await getChat(ctx.owner, target);
    if (!chat) return;
    const { existed, payload } = await readMgStore(ctx.owner, target, chat.body || []);
    if (!existed) return;
    const nodeCount = payload?.nodes && typeof payload.nodes === 'object' ? Object.keys(payload.nodes).length : 0;
    if (nodeCount > 0) {
        await writeMgEdgesDirect(ctx, target, chatKey, [], { skipLedger: true, skipGate });
        return;
    }
    await withVfsPersistentWrite(ctx.owner, async () => {
        await deleteChatState(ctx.owner, target, `${MG_NS}${FLOOR_LOG_SUFFIX}`, { syncGate: false });
        await deleteChatState(ctx.owner, target, MG_NS, { syncGate: false });
    }, { skipGate });
    if (typeof ctx.onMutated === 'function') {
        await ctx.onMutated({
            domain: 'memory_graph',
            target: { chatKey },
            action: 'delete',
            meta: { upsertedNodeIds: [], deletedNodeIds: [], syncVectors: true },
        });
    }
}

function getChatCached(ctx, target, chatKey) {
    return cachedVfsRead(ctx, `chat:doc:${chatKey}`, () => getChat(ctx.owner, target));
}

async function loadChatDocCached(ctx, target, chatKey, vfsPath) {
    const chat = await getChatCached(ctx, target, chatKey);
    if (!chat) {
        throw vfsError('ENOENT', `Chat not found for ${vfsPath}`);
    }
    return chat;
}

function readGroupMetadataCached(ctx, groupId) {
    return cachedVfsRead(ctx, `chat:group:${groupId}`, () => readGroupMetadataSnapshot(ctx.owner, groupId));
}

function listChatStateNamespacesCached(ctx, binding) {
    return cachedVfsRead(ctx, `chat:state_ns:${binding.chatKey}`, () => listChatStateNamespaces(ctx.owner, binding.target));
}

function readPlainChatStateCached(ctx, binding, namespace) {
    return cachedVfsRead(
        ctx,
        `chat:state\0${binding.chatKey}\0${namespace}`,
        () => readPlainChatStateSnapshot(ctx.owner, binding.target, namespace),
    );
}

function readFloorStateCached(ctx, binding, namespace) {
    return cachedVfsRead(ctx, `chat:floor_state\0${binding.chatKey}\0${namespace}`, async () => {
        const chat = await getChatCached(ctx, binding.target, binding.chatKey);
        const replayed = await replayFloorState(ctx.owner, binding.target, namespace, chat?.body || []);
        if (!replayed.existed) {
            return { existed: false, kind: 'json', value: null };
        }
        return { existed: true, kind: 'json', value: replayed.state };
    });
}

export async function readFloorStateLogSnapshot(owner, target, namespace) {
    const rawLog = await getChatState(owner, target, `${namespace}${FLOOR_LOG_SUFFIX}`);
    if (rawLog == null) {
        return { existed: false, kind: 'json', value: null };
    }
    return { existed: true, kind: 'json', value: cloneJson(normalizeLog(rawLog)) };
}

function readFloorStateLogCached(ctx, binding, namespace) {
    return cachedVfsRead(
        ctx,
        `chat:floor_state_log\0${binding.chatKey}\0${namespace}`,
        () => readFloorStateLogSnapshot(ctx.owner, binding.target, namespace),
    );
}

function validateFloorStateLogDoc(rawLog, vfsPath) {
    if (!isPlainObject(rawLog) || !Array.isArray(rawLog.commits)) {
        throw vfsError('EINVAL', `Floor-state log must be { version?, commits: [...] }: ${vfsPath}`);
    }
    for (let i = 0; i < rawLog.commits.length; i += 1) {
        const commit = rawLog.commits[i];
        if (!isPlainObject(commit) || !Number.isInteger(commit.floor) || commit.floor < 0 || !Array.isArray(commit.patches)) {
            throw vfsError('EINVAL', `Invalid commit[${i}] in ${vfsPath}: expected { floor: non-negative integer, patches: array }`);
        }
    }
    return normalizeLog(rawLog);
}

export async function writeFloorStateLogDirect(ctx, target, chatKey, namespace, rawLog, {
    vfsPath = `/chat/floor-state-logs/${namespace}.json`,
    skipLedger = false,
    skipGate = false,
} = {}) {
    if (namespace.endsWith(FLOOR_LOG_SUFFIX)) {
        throw vfsError('EINVAL', `Floor-state log namespace must not include "${FLOOR_LOG_SUFFIX}" suffix`);
    }
    const normalized = validateFloorStateLogDoc(rawLog, vfsPath);
    const beforeSnapshot = await readFloorStateLogSnapshot(ctx.owner, target, namespace);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await setChatState(ctx.owner, target, {
            namespace: `${namespace}${FLOOR_LOG_SUFFIX}`,
            data: cloneJson(normalized),
            syncGate: false,
        });
    }, { skipGate });
    const afterSnapshot = await readFloorStateLogSnapshot(ctx.owner, target, namespace);
    await recordVfsMutation(ctx, {
        resourceId: `floor_state_log:${encodeResourceSeg(chatKey)}#${encodeResourceSeg(namespace)}`,
        path: vfsPath,
        label: `Floor State Log ${chatKey}#${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'floor_state',
            target: { chatKey, namespace },
            action: beforeSnapshot.existed ? 'write' : 'create',
        },
        skipLedger,
    });
    if (namespace === MG_NS && typeof ctx.onMutated === 'function') {
        await ctx.onMutated({
            domain: 'memory_graph',
            target: { chatKey },
            action: 'write',
            meta: { upsertedNodeIds: [], deletedNodeIds: [], syncVectors: true },
        });
    }
}

export async function deleteFloorStateLogDirect(ctx, target, chatKey, namespace, {
    vfsPath = `/chat/floor-state-logs/${namespace}.json`,
    skipLedger = false,
    skipGate = false,
} = {}) {
    if (namespace.endsWith(FLOOR_LOG_SUFFIX)) {
        throw vfsError('EINVAL', `Floor-state log namespace must not include "${FLOOR_LOG_SUFFIX}" suffix`);
    }
    const beforeSnapshot = await readFloorStateLogSnapshot(ctx.owner, target, namespace);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Floor-state log not found: ${vfsPath}`);
    }
    await withVfsPersistentWrite(ctx.owner, async () => {
        await deleteChatState(ctx.owner, target, `${namespace}${FLOOR_LOG_SUFFIX}`, { syncGate: false });
    }, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `floor_state_log:${encodeResourceSeg(chatKey)}#${encodeResourceSeg(namespace)}`,
        path: vfsPath,
        label: `Floor State Log ${chatKey}#${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: {
            domain: 'floor_state',
            target: { chatKey, namespace },
            action: 'delete',
        },
        skipLedger,
    });
    if (namespace === MG_NS && typeof ctx.onMutated === 'function') {
        await ctx.onMutated({
            domain: 'memory_graph',
            target: { chatKey },
            action: 'write',
            meta: { upsertedNodeIds: [], deletedNodeIds: [], syncVectors: true },
        });
    }
}

function readMgStoreCached(ctx, binding) {
    return cachedVfsRead(ctx, `chat:mg_store:${binding.chatKey}`, async () => {
        const chat = await getChatCached(ctx, binding.target, binding.chatKey);
        return await readMgStore(ctx.owner, binding.target, chat?.body || []);
    });
}

function readFloorsJsonlCached(ctx, binding) {
    return cachedVfsRead(ctx, `chat:floors_jsonl:${binding.chatKey}`, async () => {
        const chat = await loadChatDocCached(ctx, binding.target, binding.chatKey, '/chat/floors.jsonl');
        return formatFloorsJsonl(chat.body);
    });
}

async function buildMgOverview(ctx, binding) {
    return cachedVfsRead(ctx, `chat:mg_overview:${binding.chatKey}`, async () => {
        const { payload, meta } = await readMgStoreCached(ctx, binding);
        const countsByType = {};
        for (const node of Object.values(payload.nodes)) {
            const t = String(node?.type || 'unknown');
            countsByType[t] = (countsByType[t] || 0) + 1;
        }
        const settings = (await cachedVfsRead(ctx, 'settings', () => getSettings(ctx.owner))) || {};
        const maxDist = Number(settings?.extension_settings?.memory_graph?.persistentInjectionMaxSeqDistance || 0);
        const persistentInjectionCutoff = maxDist > 0
            ? Math.max(0, payload.seqCounter - maxDist + 1)
            : 0;
        return {
            nodeCount: Object.keys(payload.nodes).length,
            edgeCount: payload.edges.length,
            countsByType,
            nodeSeq: payload.nodeSeq,
            seqCounter: payload.seqCounter,
            appliedSeqTo: payload.appliedSeqTo,
            loggedSeqTo: payload.loggedSeqTo,
            persistentInjectionCutoff,
            meta,
        };
    });
}

// ────────────────────────── Shared Scoped Chat & Memory-Graph Handlers ──────────────────────────

function formatFloorsJsonl(body) {
    if (!Array.isArray(body) || body.length === 0) return '';
    return `${body.map((msg, index) => JSON.stringify({ index, ...msg })).join('\n')}\n`;
}

function listKnownCharacterAvatars(owner) {
    const avatars = new Set();
    const charDir = normalizeVfsOwner(owner)?.directories?.characters;
    if (typeof charDir === 'string' && charDir && fs.existsSync(charDir)) {
        for (const file of fs.readdirSync(charDir)) {
            if (path.extname(file).toLowerCase() === '.png') {
                avatars.add(file);
            }
        }
    }
    return avatars;
}

async function listAllChatCharacterAvatars(ctx) {
    return cachedVfsRead(ctx, 'chats:char_avatars', async () => {
        const avatars = listKnownCharacterAvatars(ctx.owner);
        const all = await getChatRepo().listAll(ctx.owner.handle);
        for (const entry of all) {
            if (!entry?.key?.isGroup && entry?.key?.charDir) {
                avatars.add(`${entry.key.charDir}.png`);
            }
        }
        return [...avatars].sort((a, b) => a.localeCompare(b));
    });
}

async function listSoloChatNamesForAvatar(ctx, avatar) {
    const charDir = avatar.replace(/\.png$/i, '');
    return cachedVfsRead(ctx, `chats:char_list:${charDir}`, async () => {
        const entries = await getChatRepo().listForCharacter(ctx.owner.handle, charDir);
        const names = new Set();
        for (const entry of entries) {
            const name = stripJsonlExt(String(entry?.key?.name || '').trim());
            if (name) names.add(name);
        }
        return [...names].sort((a, b) => a.localeCompare(b));
    });
}

async function listGroupChatNamesForGroup(ctx, groupId) {
    return cachedVfsRead(ctx, `chats:group_list:${groupId}`, async () => {
        const group = await getGroup(ctx.owner, groupId);
        if (!group) return null;
        const names = new Set();
        for (const chatId of (Array.isArray(group.chats) ? group.chats : [])) {
            const clean = stripJsonlExt(String(chatId ?? '').trim());
            if (clean) names.add(clean);
        }
        if (typeof group.chat_id === 'string' && group.chat_id.trim()) {
            names.add(stripJsonlExt(group.chat_id.trim()));
        }
        const existing = [];
        for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
            const target = { isGroup: true, id: name, fileName: name, parentGroupId: groupId };
            const chat = await getChat(ctx.owner, target);
            if (chat) existing.push(name);
        }
        return existing;
    });
}

function makeScopedChatBinding({ isGroup, avatar = '', groupId = '', chatName }) {
    const cleanName = stripJsonlExt(String(chatName || '').trim());
    if (!cleanName || cleanName === '.' || cleanName === '..' || /[/\\\x00]/.test(cleanName)) {
        throw vfsError('EINVAL', `Invalid chat name: "${chatName}"`);
    }
    if (isGroup) {
        return {
            target: { isGroup: true, id: cleanName, fileName: cleanName, parentGroupId: groupId },
            chatKey: `group:${groupId}/${cleanName}`,
        };
    }
    const charDir = avatar.replace(/\.png$/i, '');
    return {
        target: { isGroup: false, avatarUrl: avatar, fileName: cleanName },
        chatKey: `${charDir}/${cleanName}`,
    };
}

async function mgLstatForBinding(ctx, binding, subSegs, prefix) {
    if (subSegs.length === 0) return makeDirStat();
    if (subSegs.length === 1) {
        if (subSegs[0] === 'overview.json') {
            const overview = await buildMgOverview(ctx, binding);
            return makeFileStat(Buffer.byteLength(formatJson(overview), 'utf8'));
        }
        if (subSegs[0] === 'edges.json') {
            const { payload } = await readMgStoreCached(ctx, binding);
            return makeFileStat(Buffer.byteLength(formatJson(payload.edges), 'utf8'));
        }
        if (subSegs[0] === 'nodes') return makeDirStat();
    }
    if (subSegs.length === 2 && subSegs[0] === 'nodes') {
        const nodeId = stripJsonSuffix(subSegs[1]);
        if (!nodeId) throw vfsError('ENOENT', `Not found: ${prefix}/${subSegs.join('/')}`);
        const { payload } = await readMgStoreCached(ctx, binding);
        const node = payload.nodes[nodeId];
        if (!node) throw vfsError('ENOENT', `Not found: ${prefix}/${subSegs.join('/')}`);
        return makeFileStat(Buffer.byteLength(formatJson(node), 'utf8'));
    }
    throw vfsError('ENOENT', `Not found: ${prefix}/${subSegs.join('/')}`);
}

async function mgReaddirForBinding(ctx, binding, subSegs, prefix) {
    if (subSegs.length === 0) {
        return [
            makeDirent('overview.json', 'file'),
            makeDirent('nodes', 'directory'),
            makeDirent('edges.json', 'file'),
        ];
    }
    if (subSegs.length === 1 && subSegs[0] === 'nodes') {
        const { payload } = await readMgStoreCached(ctx, binding);
        return Object.keys(payload.nodes)
            .sort((a, b) => a.localeCompare(b))
            .map(id => makeDirent(`${id}.json`, 'file'));
    }
    throw vfsError('ENOTDIR', `Not a directory: ${prefix}/${subSegs.join('/')}`);
}

async function mgReadFileForBinding(ctx, binding, subSegs, prefix) {
    const fullPath = `${prefix}/${subSegs.join('/')}`;
    if (subSegs.length === 1 && subSegs[0] === 'overview.json') {
        return formatJson(await buildMgOverview(ctx, binding));
    }
    if (subSegs.length === 1 && subSegs[0] === 'edges.json') {
        const { payload } = await readMgStoreCached(ctx, binding);
        return formatJson(payload.edges);
    }
    if (subSegs.length === 2 && subSegs[0] === 'nodes') {
        const nodeId = stripJsonSuffix(subSegs[1]);
        if (!nodeId) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        const { payload } = await readMgStoreCached(ctx, binding);
        const node = payload.nodes[nodeId];
        if (!node) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        return formatJson(node);
    }
    throw vfsError('ENOENT', `File not found: ${fullPath}`);
}

async function mgWriteFileForBinding(ctx, binding, subSegs, content, prefix) {
    const fullPath = `${prefix}/${subSegs.join('/')}`;
    if (subSegs.length === 1 && subSegs[0] === 'overview.json') {
        throw vfsError('EROFS', `Read-only memory graph overview: ${fullPath}`);
    }
    if (subSegs.length === 1 && subSegs[0] === 'edges.json') {
        const parsed = parseJsonWrite(content, fullPath, { expectArray: true });
        await writeMgEdgesDirect(ctx, binding.target, binding.chatKey, parsed);
        return;
    }
    if (subSegs.length === 2 && subSegs[0] === 'nodes') {
        const nodeId = stripJsonSuffix(subSegs[1]);
        if (!nodeId) throw vfsError('EINVAL', `Memory graph node filename must end in .json: ${fullPath}`);
        const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
        await writeMgNodeDirect(ctx, binding.target, binding.chatKey, nodeId, parsed);
        return;
    }
    throw vfsError('EROFS', `Cannot write to ${fullPath}`);
}

async function mgRmForBinding(ctx, binding, subSegs, prefix) {
    const fullPath = `${prefix}/${subSegs.join('/')}`;
    if (subSegs.length === 2 && subSegs[0] === 'nodes') {
        const nodeId = stripJsonSuffix(subSegs[1]);
        if (!nodeId) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        await deleteMgNodeDirect(ctx, binding.target, binding.chatKey, nodeId);
        return;
    }
    throw vfsError('EROFS', `Cannot remove ${fullPath}`);
}

async function chatEntryLstat(ctx, binding, subSegs, basePath, { groupId = null, includeMemoryGraph = false } = {}) {
    const fullPath = subSegs.length ? `${basePath}/${subSegs.join('/')}` : basePath;
    if (subSegs.length === 1 && subSegs[0] === 'group.json') {
        if (!groupId) throw vfsError('ENOENT', `No active group bound for ${fullPath}`);
        const snap = await readGroupMetadataCached(ctx, groupId);
        if (!snap.existed) throw vfsError('ENOENT', `Group not found: ${groupId}`);
        return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
    }
    if (includeMemoryGraph && subSegs[0] === 'memory-graph') {
        await loadChatDocCached(ctx, binding.target, binding.chatKey, fullPath);
        return await mgLstatForBinding(ctx, binding, subSegs.slice(1), `${basePath}/memory-graph`);
    }
    const chat = await loadChatDocCached(ctx, binding.target, binding.chatKey, fullPath);
    if (subSegs.length === 0) return makeDirStat();
    if (subSegs.length === 1) {
        if (subSegs[0] === 'metadata.json') {
            const meta = isPlainObject(chat.header?.chat_metadata) ? chat.header.chat_metadata : {};
            return makeFileStat(Buffer.byteLength(formatJson(meta), 'utf8'));
        }
        if (subSegs[0] === 'floors.jsonl') {
            return makeFileStat(Buffer.byteLength(await readFloorsJsonlCached(ctx, binding), 'utf8'));
        }
        if (subSegs[0] === 'floors' || subSegs[0] === 'state' || subSegs[0] === 'floor-state' || subSegs[0] === 'floor-state-logs') {
            return makeDirStat();
        }
    }
    if (subSegs.length === 2 && subSegs[0] === 'floors') {
        const stem = stripJsonSuffix(subSegs[1]);
        const idx = Number(stem);
        if (!stem || !Number.isInteger(idx) || idx < 0 || idx >= (chat.body?.length || 0)) {
            throw vfsError('ENOENT', `Floor not found: ${fullPath}`);
        }
        return makeFileStat(Buffer.byteLength(formatJson(chat.body[idx]), 'utf8'));
    }
    if (subSegs.length === 2 && subSegs[0] === 'state') {
        const ns = stripJsonSuffix(subSegs[1]);
        if (!ns || ns.endsWith(FLOOR_LOG_SUFFIX)) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        const snap = await readPlainChatStateCached(ctx, binding, ns);
        if (!snap.existed) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
    }
    if (subSegs.length === 2 && subSegs[0] === 'floor-state') {
        const ns = stripJsonSuffix(subSegs[1]);
        if (!ns || ns.endsWith(FLOOR_LOG_SUFFIX)) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        const snap = await readFloorStateCached(ctx, binding, ns);
        if (!snap.existed) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
    }
    if (subSegs.length === 2 && subSegs[0] === 'floor-state-logs') {
        const ns = stripJsonSuffix(subSegs[1]);
        if (!ns || ns.endsWith(FLOOR_LOG_SUFFIX)) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        const snap = await readFloorStateLogCached(ctx, binding, ns);
        if (!snap.existed) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
    }
    throw vfsError('ENOENT', `Not found: ${fullPath}`);
}

async function chatEntryReaddir(ctx, binding, subSegs, basePath, { groupId = null, includeMemoryGraph = false } = {}) {
    const fullPath = subSegs.length ? `${basePath}/${subSegs.join('/')}` : basePath;
    if (includeMemoryGraph && subSegs[0] === 'memory-graph') {
        await loadChatDocCached(ctx, binding.target, binding.chatKey, fullPath);
        return await mgReaddirForBinding(ctx, binding, subSegs.slice(1), `${basePath}/memory-graph`);
    }
    const chat = await loadChatDocCached(ctx, binding.target, binding.chatKey, fullPath);
    if (subSegs.length === 0) {
        const entries = [
            makeDirent('metadata.json', 'file'),
            makeDirent('floors.jsonl', 'file'),
            makeDirent('floors', 'directory'),
            makeDirent('state', 'directory'),
            makeDirent('floor-state', 'directory'),
            makeDirent('floor-state-logs', 'directory'),
        ];
        if (includeMemoryGraph) {
            entries.push(makeDirent('memory-graph', 'directory'));
        }
        if (groupId && (await readGroupMetadataCached(ctx, groupId)).existed) {
            entries.unshift(makeDirent('group.json', 'file'));
        }
        return entries;
    }
    if (subSegs.length === 1 && subSegs[0] === 'floors') {
        const body = Array.isArray(chat.body) ? chat.body : [];
        return body.map((_, i) => makeDirent(`${i}.json`, 'file'));
    }
    if (subSegs.length === 1 && subSegs[0] === 'state') {
        const all = await listChatStateNamespacesCached(ctx, binding);
        return all
            .filter(ns => !ns.endsWith(FLOOR_LOG_SUFFIX))
            .map(ns => makeDirent(`${ns}.json`, 'file'));
    }
    if (subSegs.length === 1 && (subSegs[0] === 'floor-state' || subSegs[0] === 'floor-state-logs')) {
        const all = await listChatStateNamespacesCached(ctx, binding);
        return all
            .filter(ns => ns.endsWith(FLOOR_LOG_SUFFIX))
            .map(ns => makeDirent(`${ns.slice(0, -FLOOR_LOG_SUFFIX.length)}.json`, 'file'));
    }
    throw vfsError('ENOTDIR', `Not a directory: ${fullPath}`);
}

async function chatEntryReadFile(ctx, binding, subSegs, basePath, { groupId = null, includeMemoryGraph = false } = {}) {
    const fullPath = `${basePath}/${subSegs.join('/')}`;
    if (subSegs.length === 1 && subSegs[0] === 'group.json') {
        if (!groupId) throw vfsError('ENOENT', `No active group bound for ${fullPath}`);
        const snap = await readGroupMetadataCached(ctx, groupId);
        if (!snap.existed) throw vfsError('ENOENT', `Group not found: ${groupId}`);
        return formatJson(snap.value);
    }
    if (includeMemoryGraph && subSegs[0] === 'memory-graph') {
        await loadChatDocCached(ctx, binding.target, binding.chatKey, fullPath);
        return await mgReadFileForBinding(ctx, binding, subSegs.slice(1), `${basePath}/memory-graph`);
    }
    const chat = await loadChatDocCached(ctx, binding.target, binding.chatKey, fullPath);
    if (subSegs.length === 1 && subSegs[0] === 'metadata.json') {
        return formatJson(isPlainObject(chat.header?.chat_metadata) ? chat.header.chat_metadata : {});
    }
    if (subSegs.length === 1 && subSegs[0] === 'floors.jsonl') {
        return await readFloorsJsonlCached(ctx, binding);
    }
    if (subSegs.length === 2 && subSegs[0] === 'floors') {
        const stem = stripJsonSuffix(subSegs[1]);
        const idx = Number(stem);
        if (!stem || !Number.isInteger(idx) || idx < 0 || idx >= (chat.body?.length || 0)) {
            throw vfsError('ENOENT', `Floor not found: ${fullPath}`);
        }
        return formatJson(chat.body[idx]);
    }
    if (subSegs.length === 2 && subSegs[0] === 'state') {
        const ns = stripJsonSuffix(subSegs[1]);
        if (!ns || ns.endsWith(FLOOR_LOG_SUFFIX)) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        const snap = await readPlainChatStateCached(ctx, binding, ns);
        if (!snap.existed) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        return formatJson(snap.value);
    }
    if (subSegs.length === 2 && subSegs[0] === 'floor-state') {
        const ns = stripJsonSuffix(subSegs[1]);
        if (!ns || ns.endsWith(FLOOR_LOG_SUFFIX)) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        const snap = await readFloorStateCached(ctx, binding, ns);
        if (!snap.existed) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        return formatJson(snap.value);
    }
    if (subSegs.length === 2 && subSegs[0] === 'floor-state-logs') {
        const ns = stripJsonSuffix(subSegs[1]);
        if (!ns || ns.endsWith(FLOOR_LOG_SUFFIX)) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        const snap = await readFloorStateLogCached(ctx, binding, ns);
        if (!snap.existed) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        return formatJson(snap.value);
    }
    throw vfsError('ENOENT', `File not found: ${fullPath}`);
}

async function chatEntryWriteFile(ctx, binding, subSegs, content, basePath, {
    groupId = null,
    includeMemoryGraph = false,
    allowCreate = false,
} = {}) {
    const fullPath = `${basePath}/${subSegs.join('/')}`;
    if (subSegs.length === 1 && subSegs[0] === 'group.json') {
        if (!groupId) throw vfsError('ENOENT', `No active group bound for ${fullPath}`);
        const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
        await writeGroupMetadataDirect(ctx, groupId, parsed, { vfsPath: fullPath });
        return;
    }
    if (includeMemoryGraph && subSegs[0] === 'memory-graph') {
        await mgWriteFileForBinding(ctx, binding, subSegs.slice(1), content, `${basePath}/memory-graph`);
        return;
    }
    if (subSegs.length === 1 && subSegs[0] === 'floors.jsonl') {
        await writeChatFloorsJsonlDirect(ctx, binding.target, binding.chatKey, content, { basePath, allowCreate });
        return;
    }
    if (subSegs.length === 1 && subSegs[0] === 'metadata.json') {
        const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
        await writeChatMetadataDirect(ctx, binding.target, binding.chatKey, parsed, { vfsPath: fullPath, allowCreate });
        return;
    }
    if (subSegs.length === 2 && subSegs[0] === 'floors') {
        const stem = stripJsonSuffix(subSegs[1]);
        const idx = Number(stem);
        if (!stem || !Number.isInteger(idx) || idx < 0 || String(idx) !== stem) {
            throw vfsError('EINVAL', `Invalid floor filename: ${fullPath}`);
        }
        const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
        await writeChatFloorDirect(ctx, binding.target, binding.chatKey, idx, parsed, { vfsPath: fullPath, allowCreate });
        return;
    }
    if (subSegs.length === 2 && subSegs[0] === 'state') {
        const ns = stripJsonSuffix(subSegs[1]);
        if (!ns) throw vfsError('EINVAL', `State filename must end in .json: ${fullPath}`);
        const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
        await writePlainChatStateDirect(ctx, binding.target, binding.chatKey, ns, parsed);
        return;
    }
    if (subSegs.length === 2 && subSegs[0] === 'floor-state') {
        const ns = stripJsonSuffix(subSegs[1]);
        if (!ns) throw vfsError('EINVAL', `Floor-state filename must end in .json: ${fullPath}`);
        const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
        await writeFloorStateDirect(ctx, binding.target, binding.chatKey, ns, parsed);
        return;
    }
    if (subSegs.length === 2 && subSegs[0] === 'floor-state-logs') {
        const ns = stripJsonSuffix(subSegs[1]);
        if (!ns) throw vfsError('EINVAL', `Floor-state log filename must end in .json: ${fullPath}`);
        const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
        await writeFloorStateLogDirect(ctx, binding.target, binding.chatKey, ns, parsed, { vfsPath: fullPath });
        return;
    }
    throw vfsError('EROFS', `Cannot write to ${fullPath}`);
}

async function chatEntryAssertCanRemove(ctx, binding, subSegs, basePath, { includeMemoryGraph = false } = {}) {
    const fullPath = `${basePath}/${subSegs.join('/')}`;
    if (includeMemoryGraph && subSegs[0] === 'memory-graph') {
        if (subSegs.length === 3 && subSegs[1] === 'nodes' && stripJsonSuffix(subSegs[2])) return;
        throw vfsError('EROFS', `Cannot remove ${fullPath}`);
    }
    if (subSegs.length === 2 && subSegs[0] === 'floors') {
        const stem = stripJsonSuffix(subSegs[1]);
        const idx = Number(stem);
        if (!stem || !Number.isInteger(idx) || idx < 0 || String(idx) !== stem) {
            throw vfsError('ENOENT', `Not found: ${fullPath}`);
        }
        const liveChat = await getChat(ctx.owner, binding.target);
        const liveLen = Array.isArray(liveChat?.body) ? liveChat.body.length : 0;
        if (idx >= liveLen) {
            throw vfsError('ENOENT', `Chat floor #${idx} not found`);
        }
        assertNoActiveChatGeneration(ctx.owner, binding.target, fullPath);
        return;
    }
    if (subSegs.length === 2 && (subSegs[0] === 'state' || subSegs[0] === 'floor-state' || subSegs[0] === 'floor-state-logs') && stripJsonSuffix(subSegs[1])) {
        return;
    }
    throw vfsError('EROFS', `Cannot remove ${fullPath}`);
}

async function chatEntryRm(ctx, binding, subSegs, basePath, { includeMemoryGraph = false } = {}) {
    const fullPath = `${basePath}/${subSegs.join('/')}`;
    if (includeMemoryGraph && subSegs[0] === 'memory-graph') {
        await mgRmForBinding(ctx, binding, subSegs.slice(1), `${basePath}/memory-graph`);
        return;
    }
    if (subSegs.length === 2 && subSegs[0] === 'floors') {
        const stem = stripJsonSuffix(subSegs[1]);
        const idx = Number(stem);
        if (!stem || !Number.isInteger(idx) || idx < 0 || String(idx) !== stem) {
            throw vfsError('ENOENT', `Not found: ${fullPath}`);
        }
        await deleteChatFloorDirect(ctx, binding.target, binding.chatKey, idx, { baseFloorsPath: `${basePath}/floors` });
        return;
    }
    if (subSegs.length === 2 && subSegs[0] === 'state') {
        const ns = stripJsonSuffix(subSegs[1]);
        if (!ns) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        await deletePlainChatStateDirect(ctx, binding.target, binding.chatKey, ns);
        return;
    }
    if (subSegs.length === 2 && subSegs[0] === 'floor-state') {
        const ns = stripJsonSuffix(subSegs[1]);
        if (!ns) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        await deleteFloorStateDirect(ctx, binding.target, binding.chatKey, ns);
        return;
    }
    if (subSegs.length === 2 && subSegs[0] === 'floor-state-logs') {
        const ns = stripJsonSuffix(subSegs[1]);
        if (!ns) throw vfsError('ENOENT', `Not found: ${fullPath}`);
        await deleteFloorStateLogDirect(ctx, binding.target, binding.chatKey, ns, { vfsPath: fullPath });
        return;
    }
    throw vfsError('EROFS', `Cannot remove ${fullPath}`);
}

// ────────────────────────── Mount Factories ──────────────────────────

export function createChatMount(ctx) {
    return {
        async lstat(segs) {
            if (segs.length === 0) return makeDirStat();
            if (segs.length === 1 && segs[0] === 'group.json') {
                const groupId = resolveActiveGroupId(ctx);
                if (!groupId) throw vfsError('ENOENT', 'No active group bound for /chat/group.json');
                const snap = await readGroupMetadataCached(ctx, groupId);
                if (!snap.existed) throw vfsError('ENOENT', `Group not found: ${groupId}`);
                return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
            }
            const binding = requireActiveChatBinding(ctx, `/chat/${segs.join('/')}`);
            return await chatEntryLstat(ctx, binding, segs, '/chat', { groupId: resolveActiveGroupId(ctx) });
        },

        async readdir(segs) {
            const groupId = resolveActiveGroupId(ctx);
            const binding = resolveActiveChatBinding(ctx);
            if (!binding) {
                if (segs.length === 0) {
                    if (groupId && (await readGroupMetadataCached(ctx, groupId)).existed) {
                        return [makeDirent('group.json', 'file')];
                    }
                    return [];
                }
                throw vfsError('ENOENT', `No active chat bound for /chat/${segs.join('/')}`);
            }
            const chat = await getChatCached(ctx, binding.target, binding.chatKey);
            if (!chat) {
                if (segs.length === 0) {
                    if (groupId && (await readGroupMetadataCached(ctx, groupId)).existed) {
                        return [makeDirent('group.json', 'file')];
                    }
                    return [];
                }
                throw vfsError('ENOENT', `Active chat not found for /chat/${segs.join('/')}`);
            }
            return await chatEntryReaddir(ctx, binding, segs, '/chat', { groupId });
        },

        async readFile(segs) {
            if (segs.length === 1 && segs[0] === 'group.json') {
                const groupId = resolveActiveGroupId(ctx);
                if (!groupId) throw vfsError('ENOENT', 'No active group bound for /chat/group.json');
                const snap = await readGroupMetadataCached(ctx, groupId);
                if (!snap.existed) throw vfsError('ENOENT', `Group not found: ${groupId}`);
                return formatJson(snap.value);
            }
            const binding = requireActiveChatBinding(ctx, `/chat/${segs.join('/')}`);
            return await chatEntryReadFile(ctx, binding, segs, '/chat', { groupId: resolveActiveGroupId(ctx) });
        },

        async writeFile(segs, content) {
            if (segs.length === 1 && segs[0] === 'group.json') {
                const groupId = resolveActiveGroupId(ctx);
                if (!groupId) throw vfsError('ENOENT', 'No active group bound for /chat/group.json');
                const parsed = parseJsonWrite(content, '/chat/group.json', { expectObject: true });
                await writeGroupMetadataDirect(ctx, groupId, parsed, { vfsPath: '/chat/group.json' });
                return;
            }
            const binding = requireActiveChatBinding(ctx, `/chat/${segs.join('/')}`);
            await chatEntryWriteFile(ctx, binding, segs, content, '/chat', { groupId: resolveActiveGroupId(ctx) });
        },

        async assertCanRemoveFile(segs) {
            const binding = requireActiveChatBinding(ctx, `/chat/${segs.join('/')}`);
            await chatEntryAssertCanRemove(ctx, binding, segs, '/chat');
        },

        async rm(segs) {
            const binding = requireActiveChatBinding(ctx, `/chat/${segs.join('/')}`);
            await chatEntryRm(ctx, binding, segs, '/chat');
        },
    };
}

export function createChatsMount(ctx) {
    async function readRecentChatsCatalog() {
        return await cachedVfsRead(ctx, 'chats:recent', async () => {
            const items = await getRecentChats(ctx.owner);
            return items.map((entry) => {
                const chat = String(entry.file_id || stripJsonlExt(entry.file_name || '')).trim();
                const isGroup = Boolean(entry.group);
                const vfsPath = isGroup
                    ? `/chats/by-group/${entry.group}/${chat}`
                    : `/chats/by-character/${entry.avatar}/${chat}`;
                return {
                    kind: isGroup ? 'group' : 'character',
                    ...(isGroup ? { group: entry.group } : { avatar: entry.avatar }),
                    chat,
                    path: vfsPath,
                    messages: Number(entry.chat_items) || 0,
                    size: entry.file_size || '',
                    lastMessageAt: entry.last_mes || '',
                    sortTime: Number(entry.sort_time) || 0,
                };
            });
        });
    }

    function parseChatsRoute(segs) {
        if (segs.length === 0) return { kind: 'root' };
        if (segs.length === 1 && segs[0] === 'recent.json') return { kind: 'recent_index' };
        if (segs[0] === 'by-character') {
            if (segs.length === 1) return { kind: 'by_char_root' };
            const avatar = segs[1];
            if (segs.length === 2) return { kind: 'char_dir', avatar };
            const chatName = segs[2];
            const binding = makeScopedChatBinding({ isGroup: false, avatar, chatName });
            return {
                kind: 'chat_entry',
                isGroup: false,
                avatar,
                chatName,
                binding,
                basePath: `/chats/by-character/${avatar}/${chatName}`,
                subSegs: segs.slice(3),
            };
        }
        if (segs[0] === 'by-group') {
            if (segs.length === 1) return { kind: 'by_group_root' };
            const groupId = segs[1];
            if (segs.length === 2) return { kind: 'group_dir', groupId };
            const chatName = segs[2];
            const binding = makeScopedChatBinding({ isGroup: true, groupId, chatName });
            return {
                kind: 'chat_entry',
                isGroup: true,
                groupId,
                chatName,
                binding,
                basePath: `/chats/by-group/${groupId}/${chatName}`,
                subSegs: segs.slice(3),
            };
        }
        return null;
    }

    return {
        async lstat(segs) {
            const route = parseChatsRoute(segs);
            if (!route) throw vfsError('ENOENT', `Not found: /chats/${segs.join('/')}`);
            if (route.kind === 'root' || route.kind === 'by_char_root' || route.kind === 'by_group_root') {
                return makeDirStat();
            }
            if (route.kind === 'recent_index') {
                const catalog = await readRecentChatsCatalog();
                return makeFileStat(Buffer.byteLength(formatJson(catalog), 'utf8'));
            }
            if (route.kind === 'char_dir') {
                const avatars = await listAllChatCharacterAvatars(ctx);
                if (!avatars.includes(route.avatar)) {
                    throw vfsError('ENOENT', `Character not found: /chats/${segs.join('/')}`);
                }
                return makeDirStat();
            }
            if (route.kind === 'group_dir') {
                const group = await getGroup(ctx.owner, route.groupId);
                if (!group) throw vfsError('ENOENT', `Group not found: /chats/${segs.join('/')}`);
                return makeDirStat();
            }
            return await chatEntryLstat(ctx, route.binding, route.subSegs, route.basePath, {
                groupId: route.isGroup ? route.groupId : null,
                includeMemoryGraph: true,
            });
        },

        async readdir(segs) {
            const route = parseChatsRoute(segs);
            if (!route) throw vfsError('ENOENT', `Not found: /chats/${segs.join('/')}`);
            if (route.kind === 'root') {
                return [
                    makeDirent('recent.json', 'file'),
                    makeDirent('by-character', 'directory'),
                    makeDirent('by-group', 'directory'),
                ];
            }
            if (route.kind === 'by_char_root') {
                const avatars = await listAllChatCharacterAvatars(ctx);
                return avatars.map(av => makeDirent(av, 'directory'));
            }
            if (route.kind === 'char_dir') {
                const avatars = await listAllChatCharacterAvatars(ctx);
                if (!avatars.includes(route.avatar)) {
                    throw vfsError('ENOENT', `Character not found: /chats/${segs.join('/')}`);
                }
                const names = await listSoloChatNamesForAvatar(ctx, route.avatar);
                return names.map(name => makeDirent(name, 'directory'));
            }
            if (route.kind === 'by_group_root') {
                const groups = await cachedVfsRead(ctx, 'groups:list', () => listGroups(ctx.owner));
                return groups
                    .map(g => String(g?.id || '').trim())
                    .filter(Boolean)
                    .sort((a, b) => a.localeCompare(b))
                    .map(id => makeDirent(id, 'directory'));
            }
            if (route.kind === 'group_dir') {
                const names = await listGroupChatNamesForGroup(ctx, route.groupId);
                if (names === null) throw vfsError('ENOENT', `Group not found: /chats/${segs.join('/')}`);
                return names.map(name => makeDirent(name, 'directory'));
            }
            return await chatEntryReaddir(ctx, route.binding, route.subSegs, route.basePath, {
                groupId: route.isGroup ? route.groupId : null,
                includeMemoryGraph: true,
            });
        },

        async readFile(segs) {
            const route = parseChatsRoute(segs);
            if (!route) {
                throw vfsError('ENOENT', `File not found: /chats/${segs.join('/')}`);
            }
            if (route.kind === 'recent_index') {
                const catalog = await readRecentChatsCatalog();
                return formatJson(catalog);
            }
            if (route.kind !== 'chat_entry') {
                throw vfsError('ENOENT', `File not found: /chats/${segs.join('/')}`);
            }
            return await chatEntryReadFile(ctx, route.binding, route.subSegs, route.basePath, {
                groupId: route.isGroup ? route.groupId : null,
                includeMemoryGraph: true,
            });
        },

        async writeFile(segs, content) {
            const route = parseChatsRoute(segs);
            if (!route || route.kind !== 'chat_entry') {
                throw vfsError('EROFS', `Cannot write to /chats/${segs.join('/')}`);
            }
            await chatEntryWriteFile(ctx, route.binding, route.subSegs, content, route.basePath, {
                groupId: route.isGroup ? route.groupId : null,
                includeMemoryGraph: true,
                allowCreate: true,
            });
        },

        async mkdir(segs, options = {}) {
            const route = parseChatsRoute(segs);
            if (!route) throw vfsError('EINVAL', `Invalid chat directory: /chats/${segs.join('/')}`);
            if (route.kind === 'root' || route.kind === 'by_char_root' || route.kind === 'by_group_root' || route.kind === 'char_dir' || route.kind === 'group_dir') {
                if (options.recursive) return;
                throw vfsError('EEXIST', `Directory already exists: /chats/${segs.join('/')}`);
            }
            if (route.kind === 'chat_entry' && route.subSegs.length === 0) {
                const existing = await getChat(ctx.owner, route.binding.target);
                if (existing) {
                    if (options.recursive) return;
                    throw vfsError('EEXIST', `Chat already exists: ${route.basePath}`);
                }
                await saveChatDoc(ctx.owner, route.binding.target, { chat_metadata: {} }, [], {
                    registerIfNewGroup: route.isGroup,
                });
                await recordVfsMutation(ctx, {
                    resourceId: `chat_meta:${encodeResourceSeg(route.binding.chatKey)}`,
                    path: `${route.basePath}/metadata.json`,
                    label: `Chat Metadata (${route.binding.chatKey})`,
                    kind: 'json',
                    beforeSnapshot: { existed: false, kind: 'json', value: null },
                    afterSnapshot: { existed: true, kind: 'json', value: {} },
                    event: {
                        domain: 'chat',
                        target: { chatKey: route.binding.chatKey },
                        action: 'create',
                    },
                });
                if (route.isGroup && typeof ctx.onMutated === 'function') {
                    await ctx.onMutated({ domain: 'group', target: route.groupId, action: 'write' });
                }
                return;
            }
            if (route.kind === 'chat_entry' && route.subSegs.length === 1
                && ['floors', 'state', 'floor-state', 'floor-state-logs', 'memory-graph'].includes(route.subSegs[0])) {
                if (options.recursive) return;
                throw vfsError('EEXIST', `Directory already exists: /chats/${segs.join('/')}`);
            }
            throw vfsError('EROFS', `Cannot create directory: /chats/${segs.join('/')}`);
        },

        async assertCanRemoveFile(segs) {
            const route = parseChatsRoute(segs);
            if (!route || route.kind !== 'chat_entry') {
                throw vfsError('EROFS', `Cannot remove /chats/${segs.join('/')}`);
            }
            await chatEntryAssertCanRemove(ctx, route.binding, route.subSegs, route.basePath, { includeMemoryGraph: true });
        },

        async rm(segs, options = {}) {
            const route = parseChatsRoute(segs);
            if (!route || route.kind !== 'chat_entry') {
                throw vfsError('EROFS', `Cannot remove /chats/${segs.join('/')}`);
            }
            if (route.subSegs.length === 0) {
                if (!options.recursive) {
                    throw vfsError('EISDIR', `Cannot remove chat directory without recursive flag: ${route.basePath}`);
                }
                const existing = await getChat(ctx.owner, route.binding.target);
                if (!existing) {
                    if (options.force) return;
                    throw vfsError('ENOENT', `Chat not found: ${route.basePath}`);
                }
                assertNoActiveChatGeneration(ctx.owner, route.binding.target, route.basePath);
                await ctx.beforeSettingsWrite?.();
                let result;
                await withVfsPersistentWrite(ctx.owner, async () => {
                    result = await deleteChatAtomic(ctx.owner, {
                        isGroup: route.isGroup,
                        avatarUrl: route.isGroup ? '' : route.avatar,
                        groupId: route.isGroup ? route.groupId : '',
                        chatFile: route.chatName,
                        selectFallbackChat: false,
                        undoable: true,
                        syncGate: false,
                    });
                });
                const tokenId = result?.undoToken || null;
                const settingsChanged = Array.isArray(result?.settingsDelta?.operations) && result.settingsDelta.operations.length > 0;
                if (tokenId && ctx.turnLedger && ctx.turnId) {
                    await pinTrashEntry(ctx.owner, tokenId);
                    await recordVfsMutation(ctx, {
                        resourceId: `trash_delete:${encodeResourceSeg(tokenId)}`,
                        path: route.basePath,
                        label: `Delete Chat ${route.binding.chatKey}`,
                        kind: 'json',
                        beforeSnapshot: {
                            existed: true,
                            kind: 'json',
                            value: {
                                tokenId,
                                kind: route.isGroup ? 'group_chat' : 'chat',
                                chatKey: route.binding.chatKey,
                            },
                        },
                        afterSnapshot: { existed: false, kind: 'json', value: null },
                        event: {
                            domain: 'chat',
                            target: { chatKey: route.binding.chatKey },
                            action: 'delete',
                            ...(settingsChanged ? { settingsChanged: true } : {}),
                        },
                    });
                } else if (typeof ctx.onMutated === 'function') {
                    await ctx.onMutated({
                        domain: 'chat',
                        target: { chatKey: route.binding.chatKey },
                        action: 'delete',
                        ...(settingsChanged ? { settingsChanged: true } : {}),
                    });
                }
                if (route.isGroup && typeof ctx.onMutated === 'function') {
                    await ctx.onMutated({ domain: 'group', target: route.groupId, action: 'write' });
                }
                return;
            }
            await chatEntryRm(ctx, route.binding, route.subSegs, route.basePath, { includeMemoryGraph: true });
        },

        async mv(srcSegs, dstSegs) {
            const srcRoute = parseChatsRoute(srcSegs);
            const dstRoute = parseChatsRoute(dstSegs);
            if (!srcRoute || !dstRoute || srcRoute.kind !== 'chat_entry' || dstRoute.kind !== 'chat_entry') {
                return false;
            }
            if (srcRoute.subSegs.length !== 0 || dstRoute.subSegs.length !== 0) {
                return false;
            }
            if (srcRoute.isGroup !== dstRoute.isGroup) {
                throw vfsError('EINVAL', 'Cannot move chat across solo/group boundaries');
            }
            if (srcRoute.isGroup && srcRoute.groupId !== dstRoute.groupId) {
                throw vfsError('EINVAL', 'Cannot move chat across different groups');
            }
            if (!srcRoute.isGroup && srcRoute.avatar !== dstRoute.avatar) {
                throw vfsError('EINVAL', 'Cannot move chat across different characters');
            }
            if (srcRoute.chatName === dstRoute.chatName) {
                return true;
            }
            assertNoActiveChatGeneration(ctx.owner, srcRoute.binding.target, srcRoute.basePath);
            let renameRes;
            await withVfsPersistentWrite(ctx.owner, async () => {
                renameRes = await renameChatAtomic(ctx.owner, {
                    isGroup: srcRoute.isGroup,
                    avatarUrl: srcRoute.isGroup ? '' : srcRoute.avatar,
                    groupId: srcRoute.isGroup ? srcRoute.groupId : '',
                    oldFileName: srcRoute.chatName,
                    newFileName: dstRoute.chatName,
                    syncGate: false,
                });
            });
            await recordVfsMutation(ctx, {
                resourceId: `chat_rename:${encodeResourceSeg(dstRoute.binding.chatKey)}`,
                path: dstRoute.basePath,
                label: `Rename Chat ${srcRoute.binding.chatKey} -> ${dstRoute.binding.chatKey}`,
                kind: 'json',
                beforeSnapshot: { existed: true, kind: 'json', value: { chatKey: srcRoute.binding.chatKey } },
                afterSnapshot: { existed: true, kind: 'json', value: { chatKey: dstRoute.binding.chatKey } },
                event: {
                    domain: 'chat',
                    target: { chatKey: dstRoute.binding.chatKey, oldChatKey: srcRoute.binding.chatKey },
                    action: 'rename',
                },
            });
            if (typeof ctx.onMutated === 'function') {
                if (renameRes?.updatedGroup && srcRoute.isGroup) {
                    await ctx.onMutated({ domain: 'group', target: srcRoute.groupId, action: 'write' });
                }
                if (renameRes?.updatedCharacterChat && !srcRoute.isGroup) {
                    await ctx.onMutated({ domain: 'character', target: srcRoute.avatar, action: 'write' });
                }
            }
            return true;
        },
    };
}

export function createMemoryGraphMount(ctx) {
    return {
        async lstat(segs) {
            if (segs.length === 0) return makeDirStat();
            const binding = requireActiveChatBinding(ctx, `/memory-graph/${segs.join('/')}`);
            return await mgLstatForBinding(ctx, binding, segs, '/memory-graph');
        },

        async readdir(segs) {
            const binding = resolveActiveChatBinding(ctx);
            if (!binding) {
                if (segs.length === 0) return [];
                throw vfsError('ENOENT', `No active chat bound for /memory-graph/${segs.join('/')}`);
            }
            return await mgReaddirForBinding(ctx, binding, segs, '/memory-graph');
        },

        async readFile(segs) {
            const binding = requireActiveChatBinding(ctx, `/memory-graph/${segs.join('/')}`);
            return await mgReadFileForBinding(ctx, binding, segs, '/memory-graph');
        },

        async writeFile(segs, content) {
            const binding = requireActiveChatBinding(ctx, `/memory-graph/${segs.join('/')}`);
            await mgWriteFileForBinding(ctx, binding, segs, content, '/memory-graph');
        },

        assertCanRemoveFile(segs) {
            const fullPath = `/memory-graph/${segs.join('/')}`;
            requireActiveChatBinding(ctx, fullPath);
            if (segs.length === 2 && segs[0] === 'nodes' && stripJsonSuffix(segs[1])) {
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async rm(segs) {
            const binding = requireActiveChatBinding(ctx, `/memory-graph/${segs.join('/')}`);
            await mgRmForBinding(ctx, binding, segs, '/memory-graph');
        },
    };
}
