import _ from 'lodash';

import { getChatRepo, getGroupRepo } from '../../storage/index.js';
import { ChatValidationError } from '../errors.js';

const MAX_GROUP_FAMILY_CACHE = 2000;
const groupFamilyCache = new Map();

function resolveOwnerHandle(owner) {
    const handle = String(owner?.handle || '').trim();
    if (!handle) {
        throw new ChatValidationError('invalid_owner', 400);
    }
    return handle;
}

export function setGroupFamilyCache(handle, chatName, familyKey) {
    if (!handle || !chatName || !familyKey) {
        return;
    }
    const key = `${handle}::${chatName}`;
    if (groupFamilyCache.size >= MAX_GROUP_FAMILY_CACHE && !groupFamilyCache.has(key)) {
        const oldestKey = groupFamilyCache.keys().next().value;
        if (oldestKey !== undefined) {
            groupFamilyCache.delete(oldestKey);
        }
    }
    groupFamilyCache.set(key, familyKey);
}

/**
 * 解析聊天所属家族标识（单聊取 charDir，群聊反查所属父群组 ID）。
 * @param {{ handle: string }} owner
 * @param {{ isGroup: boolean, charDir?: string, name?: string, groupId?: string, parentGroupId?: string, indexOverrides?: { group?: string } }} targetMeta
 * @param {object | null} [header]
 * @returns {Promise<string>}
 */
export async function resolveFamilyKey(owner, targetMeta, header = null) {
    if (!targetMeta?.isGroup) {
        return String(targetMeta?.charDir || '');
    }
    const handle = resolveOwnerHandle(owner);
    const chatName = String(targetMeta?.name || targetMeta?.groupId || '').trim();
    const explicitGroup = String(targetMeta?.parentGroupId || targetMeta?.indexOverrides?.group || '').trim();
    if (explicitGroup) {
        setGroupFamilyCache(handle, chatName, explicitGroup);
        return explicitGroup;
    }

    const cacheKey = `${handle}::${chatName}`;
    const cached = groupFamilyCache.get(cacheKey);
    if (cached) {
        return cached;
    }

    const mainChat = String(header?.chat_metadata?.main_chat || '').trim();
    try {
        const groupRepo = getGroupRepo();
        const groupRefs = await groupRepo.list(handle);
        for (const ref of groupRefs) {
            const id = ref?.key?.id;
            if (!id) continue;
            const groupData = await groupRepo.get(handle, id);
            if (!groupData) continue;
            const chats = Array.isArray(groupData.chats) ? groupData.chats.map(c => String(c || '')) : [];
            if ((chatName && (chats.includes(chatName) || String(groupData.chat_id || '') === chatName))
                || (mainChat && (chats.includes(mainChat) || String(groupData.chat_id || '') === mainChat))) {
                const resolvedGroupId = String(groupData.id || id);
                setGroupFamilyCache(handle, chatName, resolvedGroupId);
                return resolvedGroupId;
            }
        }
    } catch (err) {
        console.warn('resolveFamilyKey: GroupRepo lookup failed:', err);
    }

    return mainChat || chatName;
}

/**
 * 读取指定聊天的全部命名空间 sidecar 状态。
 * @param {{ handle: string, directories?: object }} owner
 * @param {object} targetOrMeta 已解析的 chat target（含 `repoOptions`），或配合 `resolveTargetFn` 使用的原始参数
 * @param {((owner: object, target: object) => object) | null} [resolveTargetFn]
 * @returns {Promise<Record<string, object>>}
 */
export async function loadAllChatSidecars(owner, targetOrMeta, resolveTargetFn = null) {
    const resolved = targetOrMeta?.repoOptions
        ? targetOrMeta
        : (typeof resolveTargetFn === 'function' ? resolveTargetFn(owner, targetOrMeta) : targetOrMeta);
    const repo = getChatRepo();
    const namespaces = await repo.listStateNamespaces(
        resolved.handle,
        resolved.charDir,
        resolved.name,
        resolved.repoOptions,
    );
    if (!Array.isArray(namespaces) || namespaces.length === 0) {
        return {};
    }
    const batch = await repo.getStateBatch(
        resolved.handle,
        resolved.charDir,
        resolved.name,
        namespaces,
        resolved.repoOptions,
    );
    const sidecars = {};
    for (const [ns, doc] of Object.entries(batch || {})) {
        if (doc !== null && doc !== undefined) {
            sidecars[ns] = doc;
        }
    }
    return sidecars;
}

function recordMetadataPointer(segs, changedMetaKeys, changedMetaSubKeys, wholeKeyTainted) {
    const topKey = segs[0];
    if (!topKey) {
        return;
    }
    changedMetaKeys.add(topKey);
    if (segs.length === 1) {
        wholeKeyTainted.add(topKey);
        delete changedMetaSubKeys[topKey];
        return;
    }
    if (segs.length >= 2 && segs[1] && !wholeKeyTainted.has(topKey)) {
        if (!Array.isArray(changedMetaSubKeys[topKey])) {
            changedMetaSubKeys[topKey] = [];
        }
        if (!changedMetaSubKeys[topKey].includes(segs[1])) {
            changedMetaSubKeys[topKey].push(segs[1]);
        }
    }
}

/**
 * 从 RFC 6902 `patchMessages` 操作列表中提取增量 CAS 变更提示（含二级 metadata 路径与根键污染保护）。
 * @param {Array<{ op?: string, path?: string, from?: string }>} operations
 * @param {object} [chatMetadata]
 * @returns {object}
 */
export function extractPatchMutationHint(operations, chatMetadata = {}) {
    const changedIndices = new Set();
    const initialMetaKeys = _.isObjectLike(chatMetadata) && !Array.isArray(chatMetadata)
        ? Object.keys(chatMetadata)
        : [];
    const changedMetaKeys = new Set(initialMetaKeys);
    // patchMessages 顶层传入的 chatMetadata 会整键浅合并覆盖对应顶层键，必须标记整键污染，禁止仅传子键提示
    const wholeKeyTainted = new Set(initialMetaKeys);
    const changedMetaSubKeys = {};
    let removedCount = 0;
    let hasDocumentLevelBodyOp = false;

    for (const op of (Array.isArray(operations) ? operations : [])) {
        const opName = String(op?.op || '').trim().toLowerCase();
        const pointers = [op?.path, op?.from];
        for (let idxPtr = 0; idxPtr < pointers.length; idxPtr += 1) {
            const pathStr = typeof pointers[idxPtr] === 'string' ? pointers[idxPtr] : '';
            if (!pathStr && idxPtr > 0) {
                continue;
            }
            if (pathStr === '' || pathStr === '/body') {
                hasDocumentLevelBodyOp = true;
                continue;
            }
            if (pathStr.startsWith('/header/chat_metadata/')) {
                const segs = pathStr
                    .slice('/header/chat_metadata/'.length)
                    .split('/')
                    .map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'));
                recordMetadataPointer(segs, changedMetaKeys, changedMetaSubKeys, wholeKeyTainted);
                continue;
            }
            if (pathStr === '/header' || pathStr === '/header/chat_metadata') {
                hasDocumentLevelBodyOp = true;
                continue;
            }
            const bodyMatch = pathStr.match(/^\/(?:body\/)?(\d+)(?:\/|$)/);
            if (bodyMatch) {
                const idx = Number(bodyMatch[1]);
                if (Number.isInteger(idx) && idx >= 0) {
                    changedIndices.add(idx);
                    if (idxPtr === 0 && opName === 'remove') {
                        removedCount += 1;
                    }
                }
                continue;
            }
            if (pathStr === '/-' || pathStr === '/body/-') {
                hasDocumentLevelBodyOp = true;
            }
        }
    }

    if (hasDocumentLevelBodyOp) {
        return {
            kind: 'full',
        };
    }

    const subKeysOpt = Object.keys(changedMetaSubKeys).length > 0 ? { changedMetaSubKeys } : {};
    return {
        kind: 'patch',
        changedIndices: [...changedIndices].sort((a, b) => a - b),
        removedCount,
        changedMetaKeys: [...changedMetaKeys],
        ...subKeysOpt,
    };
}

/**
 * 从 RFC 6902 `patchMetadata` 操作列表中提取 metadata 增量变更提示。
 * @param {Array<{ op?: string, path?: string, from?: string }>} operations
 * @returns {object}
 */
export function extractMetadataPatchHint(operations) {
    const changedMetaKeys = new Set();
    const wholeKeyTainted = new Set();
    const changedMetaSubKeys = {};
    let hasRootMetaOp = false;

    for (const op of (Array.isArray(operations) ? operations : [])) {
        for (const rawPointer of [op?.path, op?.from]) {
            if (typeof rawPointer !== 'string') {
                continue;
            }
            if (rawPointer === '' || rawPointer === '/') {
                hasRootMetaOp = true;
                continue;
            }
            const segs = rawPointer.slice(1).split('/').map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'));
            recordMetadataPointer(segs, changedMetaKeys, changedMetaSubKeys, wholeKeyTainted);
        }
    }

    if (hasRootMetaOp) {
        // 省略 changedMetaKeys 使 storeHeaderCas 安全重检全部 metadata 键，同时保留 kind: 'meta' 跳过全部楼层扫描
        return { kind: 'meta' };
    }

    return {
        kind: 'meta',
        changedMetaKeys: [...changedMetaKeys],
        ...(Object.keys(changedMetaSubKeys).length > 0 ? { changedMetaSubKeys } : {}),
    };
}
