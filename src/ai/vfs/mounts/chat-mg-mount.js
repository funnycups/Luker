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
    deleteChatState,
    getChat,
    getChatState,
    listChatStateNamespaces,
    saveChat,
    setChatState,
} from '../../../chats/service.js';
import { editGroup, getGroup } from '../../../groups/service.js';
import { getActivePersistedTasks } from '../../../luker-dispatch/chat-persistence.js';
import { getSettings } from '../../../settings/service.js';
import { ConflictError } from '../../../storage/errors.js';
import {
    cachedVfsRead,
    cloneJson,
    encodeResourceSeg,
    formatJson,
    isPlainObject,
    makeDirStat,
    makeDirent,
    makeFileStat,
    parseJsonWrite,
    recordVfsMutation,
    stripJsonSuffix,
    vfsError,
    withVfsPersistentWrite,
} from '../path-utils.js';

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

async function saveChatDoc(owner, target, header, body, { skipGate = false } = {}) {
    await withVfsPersistentWrite(owner, async () => {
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

export async function readGroupMetadataSnapshot(owner, groupId) {
    const group = await getGroup(owner, groupId);
    if (!group) return { existed: false, kind: 'json', value: null };
    return { existed: true, kind: 'json', value: cloneJson(group) };
}

export async function writeGroupMetadataDirect(ctx, groupId, nextGroup, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(nextGroup)) {
        throw vfsError('EINVAL', 'Group metadata must be a JSON object: /chat/group.json');
    }
    const beforeSnapshot = await readGroupMetadataSnapshot(ctx.owner, groupId);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Group not found: ${groupId}`);
    }
    const normalized = {
        ...cloneJson(nextGroup),
        id: groupId,
    };
    await withVfsPersistentWrite(ctx.owner, async () => {
        await editGroup(ctx.owner, normalized, { syncGate: false });
    }, { skipGate });
    const afterSnapshot = await readGroupMetadataSnapshot(ctx.owner, groupId);
    await recordVfsMutation(ctx, {
        resourceId: `group:${encodeResourceSeg(groupId)}`,
        path: '/chat/group.json',
        label: `Group ${normalized.name || groupId}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: 'group', target: groupId, action: 'write' },
        skipLedger,
    });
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

export async function writeChatMetadataDirect(ctx, target, chatKey, nextMeta, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(nextMeta)) {
        throw vfsError('EINVAL', 'Chat metadata must be a JSON object');
    }
    const chat = await loadChatDoc(ctx.owner, target, '/chat/metadata.json');
    const beforeSnapshot = {
        existed: true,
        kind: 'json',
        value: cloneJson(isPlainObject(chat.header?.chat_metadata) ? chat.header.chat_metadata : {}),
    };
    const nextHeader = {
        ...(isPlainObject(chat.header) ? cloneJson(chat.header) : {}),
        chat_metadata: cloneJson(nextMeta),
    };
    await saveChatDoc(ctx.owner, target, nextHeader, chat.body || [], { skipGate });
    const afterSnapshot = await readChatMetadataSnapshot(ctx.owner, target);
    await recordVfsMutation(ctx, {
        resourceId: `chat_meta:${encodeResourceSeg(chatKey)}`,
        path: '/chat/metadata.json',
        label: `Chat Metadata (${chatKey})`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: 'chat', target: { chatKey }, action: 'write' },
        skipLedger,
    });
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

export async function writeChatFloorDirect(ctx, target, chatKey, floorIndex, nextMessage, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(nextMessage)) {
        throw vfsError('EINVAL', `Chat floor ${floorIndex} must be a JSON object`);
    }
    assertNoActiveChatGeneration(ctx.owner, target, `/chat/floors/${floorIndex}.json`);
    const chat = await loadChatDoc(ctx.owner, target, `/chat/floors/${floorIndex}.json`);
    const body = Array.isArray(chat.body) ? cloneJson(chat.body) : [];
    if (!Number.isInteger(floorIndex) || floorIndex < 0 || floorIndex > body.length) {
        throw vfsError('EINVAL', `Floor index ${floorIndex} out of bounds (chat has ${body.length} floors)`);
    }
    const existed = floorIndex < body.length;
    const beforeSnapshot = existed
        ? { existed: true, kind: 'json', value: cloneJson(body[floorIndex]) }
        : { existed: false, kind: 'json', value: null };
    body[floorIndex] = cloneJson(nextMessage);
    await saveChatDoc(ctx.owner, target, chat.header || { chat_metadata: {} }, body, { skipGate });
    const afterSnapshot = await readChatFloorSnapshot(ctx.owner, target, floorIndex);
    await recordVfsMutation(ctx, {
        resourceId: `chat_floor:${encodeResourceSeg(chatKey)}#${floorIndex}`,
        path: `/chat/floors/${floorIndex}.json`,
        label: `Chat Floor #${floorIndex} (${chatKey})`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: 'chat', target: { chatKey }, action: existed ? 'write' : 'create' },
        skipLedger,
    });
}

export async function deleteChatFloorDirect(ctx, target, chatKey, floorIndex, { skipLedger = false, skipGate = false } = {}) {
    assertNoActiveChatGeneration(ctx.owner, target, `/chat/floors/${floorIndex}.json`);
    const chat = await loadChatDoc(ctx.owner, target, `/chat/floors/${floorIndex}.json`);
    const body = Array.isArray(chat.body) ? cloneJson(chat.body) : [];
    if (!Number.isInteger(floorIndex) || floorIndex < 0 || floorIndex >= body.length) {
        throw vfsError('ENOENT', `Chat floor not found: /chat/floors/${floorIndex}.json`);
    }
    if (floorIndex !== body.length - 1) {
        throw vfsError(
            'EINVAL',
            `Cannot delete non-tail chat floor #${floorIndex} because later floors exist (chat length ${body.length})`,
        );
    }
    const beforeSnapshot = { existed: true, kind: 'json', value: cloneJson(body[floorIndex]) };
    body.pop();
    await saveChatDoc(ctx.owner, target, chat.header || { chat_metadata: {} }, body, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `chat_floor:${encodeResourceSeg(chatKey)}#${floorIndex}`,
        path: `/chat/floors/${floorIndex}.json`,
        label: `Chat Floor #${floorIndex} (${chatKey})`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: { domain: 'chat', target: { chatKey }, action: 'delete' },
        skipLedger,
    });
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

// ────────────────────────── Mount Factories ──────────────────────────

function formatFloorsJsonl(body) {
    if (!Array.isArray(body) || body.length === 0) return '';
    return `${body.map((msg, index) => JSON.stringify({ index, ...msg })).join('\n')}\n`;
}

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
            const chat = await loadChatDocCached(ctx, binding.target, binding.chatKey, `/chat/${segs.join('/')}`);

            if (segs.length === 1) {
                if (segs[0] === 'metadata.json') {
                    const meta = isPlainObject(chat.header?.chat_metadata) ? chat.header.chat_metadata : {};
                    return makeFileStat(Buffer.byteLength(formatJson(meta), 'utf8'));
                }
                if (segs[0] === 'floors.jsonl') {
                    return makeFileStat(Buffer.byteLength(await readFloorsJsonlCached(ctx, binding), 'utf8'));
                }
                if (segs[0] === 'floors' || segs[0] === 'state' || segs[0] === 'floor-state') {
                    return makeDirStat();
                }
            }
            if (segs.length === 2 && segs[0] === 'floors') {
                const stem = stripJsonSuffix(segs[1]);
                const idx = Number(stem);
                if (!stem || !Number.isInteger(idx) || idx < 0 || idx >= (chat.body?.length || 0)) {
                    throw vfsError('ENOENT', `Floor not found: /chat/${segs.join('/')}`);
                }
                return makeFileStat(Buffer.byteLength(formatJson(chat.body[idx]), 'utf8'));
            }
            if (segs.length === 2 && segs[0] === 'state') {
                const ns = stripJsonSuffix(segs[1]);
                if (!ns || ns.endsWith(FLOOR_LOG_SUFFIX)) {
                    throw vfsError('ENOENT', `Not found: /chat/${segs.join('/')}`);
                }
                const snap = await readPlainChatStateCached(ctx, binding, ns);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: /chat/${segs.join('/')}`);
                return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
            }
            if (segs.length === 2 && segs[0] === 'floor-state') {
                const ns = stripJsonSuffix(segs[1]);
                if (!ns || ns.endsWith(FLOOR_LOG_SUFFIX)) {
                    throw vfsError('ENOENT', `Not found: /chat/${segs.join('/')}`);
                }
                const snap = await readFloorStateCached(ctx, binding, ns);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: /chat/${segs.join('/')}`);
                return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
            }
            throw vfsError('ENOENT', `Not found: /chat/${segs.join('/')}`);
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
            if (segs.length === 0) {
                const entries = [
                    makeDirent('metadata.json', 'file'),
                    makeDirent('floors.jsonl', 'file'),
                    makeDirent('floors', 'directory'),
                    makeDirent('state', 'directory'),
                    makeDirent('floor-state', 'directory'),
                ];
                if (groupId && (await readGroupMetadataCached(ctx, groupId)).existed) {
                    entries.unshift(makeDirent('group.json', 'file'));
                }
                return entries;
            }
            if (segs.length === 1 && segs[0] === 'floors') {
                const body = Array.isArray(chat.body) ? chat.body : [];
                return body.map((_, i) => makeDirent(`${i}.json`, 'file'));
            }
            if (segs.length === 1 && segs[0] === 'state') {
                const all = await listChatStateNamespacesCached(ctx, binding);
                return all
                    .filter(ns => !ns.endsWith(FLOOR_LOG_SUFFIX))
                    .map(ns => makeDirent(`${ns}.json`, 'file'));
            }
            if (segs.length === 1 && segs[0] === 'floor-state') {
                const all = await listChatStateNamespacesCached(ctx, binding);
                return all
                    .filter(ns => ns.endsWith(FLOOR_LOG_SUFFIX))
                    .map(ns => makeDirent(`${ns.slice(0, -FLOOR_LOG_SUFFIX.length)}.json`, 'file'));
            }
            throw vfsError('ENOTDIR', `Not a directory: /chat/${segs.join('/')}`);
        },

        async readFile(segs) {
            const fullPath = `/chat/${segs.join('/')}`;
            if (segs.length === 1 && segs[0] === 'group.json') {
                const groupId = resolveActiveGroupId(ctx);
                if (!groupId) throw vfsError('ENOENT', 'No active group bound for /chat/group.json');
                const snap = await readGroupMetadataCached(ctx, groupId);
                if (!snap.existed) throw vfsError('ENOENT', `Group not found: ${groupId}`);
                return formatJson(snap.value);
            }
            const binding = requireActiveChatBinding(ctx, fullPath);
            const chat = await loadChatDocCached(ctx, binding.target, binding.chatKey, fullPath);
            if (segs.length === 1 && segs[0] === 'metadata.json') {
                return formatJson(isPlainObject(chat.header?.chat_metadata) ? chat.header.chat_metadata : {});
            }
            if (segs.length === 1 && segs[0] === 'floors.jsonl') {
                return await readFloorsJsonlCached(ctx, binding);
            }
            if (segs.length === 2 && segs[0] === 'floors') {
                const stem = stripJsonSuffix(segs[1]);
                const idx = Number(stem);
                if (!stem || !Number.isInteger(idx) || idx < 0 || idx >= (chat.body?.length || 0)) {
                    throw vfsError('ENOENT', `Floor not found: ${fullPath}`);
                }
                return formatJson(chat.body[idx]);
            }
            if (segs.length === 2 && segs[0] === 'state') {
                const ns = stripJsonSuffix(segs[1]);
                if (!ns || ns.endsWith(FLOOR_LOG_SUFFIX)) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                const snap = await readPlainChatStateCached(ctx, binding, ns);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                return formatJson(snap.value);
            }
            if (segs.length === 2 && segs[0] === 'floor-state') {
                const ns = stripJsonSuffix(segs[1]);
                if (!ns || ns.endsWith(FLOOR_LOG_SUFFIX)) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                const snap = await readFloorStateCached(ctx, binding, ns);
                if (!snap.existed) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                return formatJson(snap.value);
            }
            throw vfsError('ENOENT', `File not found: ${fullPath}`);
        },

        async writeFile(segs, content) {
            const fullPath = `/chat/${segs.join('/')}`;
            if (segs.length === 1 && segs[0] === 'group.json') {
                const groupId = resolveActiveGroupId(ctx);
                if (!groupId) throw vfsError('ENOENT', 'No active group bound for /chat/group.json');
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeGroupMetadataDirect(ctx, groupId, parsed);
                return;
            }
            if (segs.length === 1 && segs[0] === 'floors.jsonl') {
                throw vfsError('EROFS', `Read-only NDJSON view: ${fullPath}; edit /chat/floors/<index>.json instead`);
            }
            const binding = requireActiveChatBinding(ctx, fullPath);
            if (segs.length === 1 && segs[0] === 'metadata.json') {
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeChatMetadataDirect(ctx, binding.target, binding.chatKey, parsed);
                return;
            }
            if (segs.length === 2 && segs[0] === 'floors') {
                const stem = stripJsonSuffix(segs[1]);
                const idx = Number(stem);
                if (!stem || !Number.isInteger(idx) || idx < 0 || String(idx) !== stem) {
                    throw vfsError('EINVAL', `Invalid floor filename: ${fullPath}`);
                }
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeChatFloorDirect(ctx, binding.target, binding.chatKey, idx, parsed);
                return;
            }
            if (segs.length === 2 && segs[0] === 'state') {
                const ns = stripJsonSuffix(segs[1]);
                if (!ns) throw vfsError('EINVAL', `State filename must end in .json: ${fullPath}`);
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writePlainChatStateDirect(ctx, binding.target, binding.chatKey, ns, parsed);
                return;
            }
            if (segs.length === 2 && segs[0] === 'floor-state') {
                const ns = stripJsonSuffix(segs[1]);
                if (!ns) throw vfsError('EINVAL', `Floor-state filename must end in .json: ${fullPath}`);
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeFloorStateDirect(ctx, binding.target, binding.chatKey, ns, parsed);
                return;
            }
            throw vfsError('EROFS', `Cannot write to ${fullPath}`);
        },

        async assertCanRemoveFile(segs) {
            const fullPath = `/chat/${segs.join('/')}`;
            const binding = requireActiveChatBinding(ctx, fullPath);
            if (segs.length === 2 && segs[0] === 'floors') {
                const stem = stripJsonSuffix(segs[1]);
                const idx = Number(stem);
                if (!stem || !Number.isInteger(idx) || idx < 0 || String(idx) !== stem) {
                    throw vfsError('ENOENT', `Not found: ${fullPath}`);
                }
                const liveChat = await getChat(ctx.owner, binding.target);
                const liveLen = Array.isArray(liveChat?.body) ? liveChat.body.length : 0;
                if (idx >= liveLen) {
                    throw vfsError('ENOENT', `Chat floor #${idx} not found`);
                }
                if (idx !== liveLen - 1) {
                    throw vfsError('EINVAL', `Only the tail floor can be deleted (requested floor #${idx}, tail is #${liveLen - 1})`);
                }
                assertNoActiveChatGeneration(ctx.owner, binding.target, fullPath);
                return;
            }
            if (segs.length === 2 && (segs[0] === 'state' || segs[0] === 'floor-state') && stripJsonSuffix(segs[1])) {
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async rm(segs) {
            const fullPath = `/chat/${segs.join('/')}`;
            const binding = requireActiveChatBinding(ctx, fullPath);
            if (segs.length === 2 && segs[0] === 'floors') {
                const stem = stripJsonSuffix(segs[1]);
                const idx = Number(stem);
                if (!stem || !Number.isInteger(idx) || idx < 0 || String(idx) !== stem) {
                    throw vfsError('ENOENT', `Not found: ${fullPath}`);
                }
                await deleteChatFloorDirect(ctx, binding.target, binding.chatKey, idx);
                return;
            }
            if (segs.length === 2 && segs[0] === 'state') {
                const ns = stripJsonSuffix(segs[1]);
                if (!ns) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                await deletePlainChatStateDirect(ctx, binding.target, binding.chatKey, ns);
                return;
            }
            if (segs.length === 2 && segs[0] === 'floor-state') {
                const ns = stripJsonSuffix(segs[1]);
                if (!ns) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                await deleteFloorStateDirect(ctx, binding.target, binding.chatKey, ns);
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },
    };
}

export function createMemoryGraphMount(ctx) {
    return {
        async lstat(segs) {
            if (segs.length === 0) return makeDirStat();
            const binding = requireActiveChatBinding(ctx, `/memory-graph/${segs.join('/')}`);
            if (segs.length === 1) {
                if (segs[0] === 'overview.json') {
                    const overview = await buildMgOverview(ctx, binding);
                    return makeFileStat(Buffer.byteLength(formatJson(overview), 'utf8'));
                }
                if (segs[0] === 'edges.json') {
                    const { payload } = await readMgStoreCached(ctx, binding);
                    return makeFileStat(Buffer.byteLength(formatJson(payload.edges), 'utf8'));
                }
                if (segs[0] === 'nodes') return makeDirStat();
            }
            if (segs.length === 2 && segs[0] === 'nodes') {
                const nodeId = stripJsonSuffix(segs[1]);
                if (!nodeId) throw vfsError('ENOENT', `Not found: /memory-graph/${segs.join('/')}`);
                const { payload } = await readMgStoreCached(ctx, binding);
                const node = payload.nodes[nodeId];
                if (!node) throw vfsError('ENOENT', `Not found: /memory-graph/${segs.join('/')}`);
                return makeFileStat(Buffer.byteLength(formatJson(node), 'utf8'));
            }
            throw vfsError('ENOENT', `Not found: /memory-graph/${segs.join('/')}`);
        },

        async readdir(segs) {
            const binding = resolveActiveChatBinding(ctx);
            if (!binding) {
                if (segs.length === 0) return [];
                throw vfsError('ENOENT', `No active chat bound for /memory-graph/${segs.join('/')}`);
            }
            if (segs.length === 0) {
                return [
                    makeDirent('overview.json', 'file'),
                    makeDirent('nodes', 'directory'),
                    makeDirent('edges.json', 'file'),
                ];
            }
            if (segs.length === 1 && segs[0] === 'nodes') {
                const { payload } = await readMgStoreCached(ctx, binding);
                return Object.keys(payload.nodes)
                    .sort((a, b) => a.localeCompare(b))
                    .map(id => makeDirent(`${id}.json`, 'file'));
            }
            throw vfsError('ENOTDIR', `Not a directory: /memory-graph/${segs.join('/')}`);
        },

        async readFile(segs) {
            const fullPath = `/memory-graph/${segs.join('/')}`;
            const binding = requireActiveChatBinding(ctx, fullPath);
            if (segs.length === 1 && segs[0] === 'overview.json') {
                return formatJson(await buildMgOverview(ctx, binding));
            }
            if (segs.length === 1 && segs[0] === 'edges.json') {
                const { payload } = await readMgStoreCached(ctx, binding);
                return formatJson(payload.edges);
            }
            if (segs.length === 2 && segs[0] === 'nodes') {
                const nodeId = stripJsonSuffix(segs[1]);
                if (!nodeId) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                const { payload } = await readMgStoreCached(ctx, binding);
                const node = payload.nodes[nodeId];
                if (!node) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                return formatJson(node);
            }
            throw vfsError('ENOENT', `File not found: ${fullPath}`);
        },

        async writeFile(segs, content) {
            const fullPath = `/memory-graph/${segs.join('/')}`;
            if (segs.length === 1 && segs[0] === 'overview.json') {
                throw vfsError('EROFS', `Read-only memory graph overview: ${fullPath}`);
            }
            const binding = requireActiveChatBinding(ctx, fullPath);
            if (segs.length === 1 && segs[0] === 'edges.json') {
                const parsed = parseJsonWrite(content, fullPath, { expectArray: true });
                await writeMgEdgesDirect(ctx, binding.target, binding.chatKey, parsed);
                return;
            }
            if (segs.length === 2 && segs[0] === 'nodes') {
                const nodeId = stripJsonSuffix(segs[1]);
                if (!nodeId) throw vfsError('EINVAL', `Memory graph node filename must end in .json: ${fullPath}`);
                const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                await writeMgNodeDirect(ctx, binding.target, binding.chatKey, nodeId, parsed);
                return;
            }
            throw vfsError('EROFS', `Cannot write to ${fullPath}`);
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
            const fullPath = `/memory-graph/${segs.join('/')}`;
            const binding = requireActiveChatBinding(ctx, fullPath);
            if (segs.length === 2 && segs[0] === 'nodes') {
                const nodeId = stripJsonSuffix(segs[1]);
                if (!nodeId) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                await deleteMgNodeDirect(ctx, binding.target, binding.chatKey, nodeId);
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },
    };
}
