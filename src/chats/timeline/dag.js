import crypto from 'node:crypto';

import {
    getBlobJson,
    reconstructFloor,
    reconstructHeader,
    reconstructSidecars,
} from './cas.js';
import { sha256Hex } from './codec.js';

/** Regenerate 无头降级配对时间窗：10 分钟 */
export const REGEN_PAIR_WINDOW_MS = 10 * 60 * 1000;

/** 内存中的待配对 Regenerate 状态：`${ownerHandle}\0${familyId}\0${chatName}` -> PendingRegen */
const pendingRegenMap = new Map();

/**
 * 生成短随机 ID。
 * @param {string} prefix
 * @returns {string}
 */
function makeId(prefix) {
    return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

/**
 * 计算楼层前缀的稳定内容哈希（用于 Regenerate 配对与家族树前缀匹配）。
 * @param {object[]} records
 * @param {number} [length]
 * @returns {string}
 */
export function computePrefixContentHash(records, length = records.length) {
    const end = Math.max(0, Math.min(records.length, length));
    const parts = new Array(end);
    for (let i = 0; i < end; i++) {
        parts[i] = records[i]?.contentHash || '';
    }
    return sha256Hex(parts.join('|'));
}

/**
 * 计算两组楼层记录的最长公共内容前缀长度（LCP，同时要求选中 swipe 一致）。
 * @param {object[]} a
 * @param {object[]} b
 * @returns {number}
 */
function computeCommonPrefixLength(a, b) {
    const len = Math.min(a.length, b.length);
    let i = 0;
    while (i < len && a[i].contentHash === b[i].contentHash && a[i].activeSwipeHash === b[i].activeSwipeHash) {
        i += 1;
    }
    return i;
}

/**
 * 清理过期的待配对 Regenerate 记录。
 * @param {number} now
 */
function pruneExpiredPendingRegens(now) {
    for (const [key, item] of pendingRegenMap.entries()) {
        if (now - item.createdAt > REGEN_PAIR_WINDOW_MS) {
            pendingRegenMap.delete(key);
        }
    }
}

/**
 * 重命名或删除聊天时迁移/清理 pendingRegen 状态。
 * @param {string} oldSessionKey
 * @param {string | null} newSessionKey
 */
export function moveOrDeletePendingRegen(oldSessionKey, newSessionKey) {
    const existing = pendingRegenMap.get(oldSessionKey);
    pendingRegenMap.delete(oldSessionKey);
    if (existing && newSessionKey) {
        pendingRegenMap.set(newSessionKey, existing);
    }
}

/**
 * 清空所有内存中的 pendingRegen 状态（单测隔离用）。
 */
export function clearAllPendingRegens() {
    pendingRegenMap.clear();
}

/**
 * 在指定分支祖先链上查找楼层数最接近 `targetFloorCount` 的历史提交作为分叉锚点。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {string} headCommitId
 * @param {number} targetFloorCount
 * @returns {string}
 */
function findAncestorCommitAtFloorCount(db, headCommitId, targetFloorCount) {
    const visited = new Set();
    let curId = headCommitId;
    let bestId = headCommitId;
    let hops = 0;

    while (curId && hops < 500) {
        if (visited.has(curId)) break;
        visited.add(curId);
        const row = db.get('SELECT id, parent_id, floor_count FROM commits WHERE id = ?', curId);
        if (!row) break;
        if (row.floor_count === targetFloorCount) {
            return row.id;
        }
        if (row.floor_count <= targetFloorCount) {
            bestId = row.id;
            break;
        }
        bestId = row.id;
        curId = row.parent_id;
        hops += 1;
    }
    return bestId;
}

/**
 * 对首次出现的新聊天（如手动 Branch / Checkpoint 新建 `.jsonl`），
 * 通过 `chat_metadata.main_chat` 与楼层前缀哈希自动在家族库内查找父分支与分叉点，不依赖 `extra.branches`。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {object[]} newRecords
 * @param {string | null} mainChat
 * @param {Map<string, Buffer>} rawCache
 * @returns {{ parentBranch: any, forkCommitId: string, forkFloor: number } | null}
 */
function findFamilyForkParent(db, newRecords, mainChat, rawCache) {
    if (!Array.isArray(newRecords) || newRecords.length === 0) {
        return null;
    }
    const branches = db.all('SELECT * FROM branches ORDER BY updated_at DESC, rowid DESC LIMIT 80');
    if (branches.length === 0) {
        return null;
    }

    // 优先比对 main_chat 同名分支，再比对同家族其余分支
    const ordered = branches.slice().sort((a, b) => {
        const aHit = mainChat && a.chat_name === mainChat ? 1 : 0;
        const bHit = mainChat && b.chat_name === mainChat ? 1 : 0;
        if (aHit !== bHit) return bHit - aHit;
        return b.updated_at - a.updated_at;
    });

    let bestMatch = null;
    for (const branch of ordered) {
        const headCommit = db.get('SELECT id, floor_list_hash, floor_count FROM commits WHERE id = ?', branch.head_commit_id);
        if (!headCommit) continue;
        let headRecords;
        try {
            headRecords = getBlobJson(db, headCommit.floor_list_hash, rawCache);
        } catch {
            continue;
        }
        if (!Array.isArray(headRecords) || headRecords.length === 0) continue;

        const lcp = computeCommonPrefixLength(headRecords, newRecords);
        if (lcp <= 0) continue;

        if (!bestMatch || lcp > bestMatch.lcp || (lcp === bestMatch.lcp && mainChat && branch.chat_name === mainChat)) {
            bestMatch = { branch, headCommit, lcp };
        }
    }

    if (!bestMatch) {
        return null;
    }

    const forkCommitId = findAncestorCommitAtFloorCount(db, bestMatch.headCommit.id, bestMatch.lcp);
    return {
        parentBranch: bestMatch.branch,
        forkCommitId,
        forkFloor: bestMatch.lcp,
    };
}

/**
 * 查找指定聊天当前活跃的分支（优先未归档且最近更新的分支）。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {string} chatName
 * @returns {any | null}
 */
function getActiveBranchForChat(db, chatName) {
    return db.get(
        `SELECT * FROM branches
         WHERE chat_name = ? AND is_archived = 0
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
        chatName,
    ) || db.get(
        `SELECT * FROM branches
         WHERE chat_name = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
        chatName,
    ) || null;
}

/**
 * 格式化时间短标签（HH:mm），用于自动分支命名。
 * @param {number} ts
 * @returns {string}
 */
function formatShortTime(ts) {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
}

/**
 * 规范化单行预览文本：折叠多余换行与空白、去掉首尾空格并按上限截断。
 * @param {unknown} raw
 * @param {number} [maxLen]
 * @returns {string}
 */
function sanitizePreviewText(raw, maxLen = 120) {
    const clean = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) {
        return '';
    }
    if (clean.length <= maxLen) {
        return clean;
    }
    return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * 从当前楼层列表中提取用于 commit 展示的真实对话预览文本：
 * 优先取最末楼对话正文；若最末楼为无正文占位/工具楼，则向前追溯最近一条有正文的楼层，
 * 确保手动快照、回滚前快照、检查点、分支与 Swipe 候选均带可读对话摘录。
 * @param {object[]} floorRecords
 * @param {number} [maxLen]
 * @returns {string}
 */
function getTailPreview(floorRecords, maxLen = 120) {
    if (!Array.isArray(floorRecords) || floorRecords.length === 0) {
        return '';
    }
    for (let i = floorRecords.length - 1; i >= 0; i--) {
        const rec = floorRecords[i];
        const bodyText = sanitizePreviewText(rec?.preview || '', maxLen);
        if (!bodyText) continue;
        const speaker = rec?.name ? `${String(rec.name).trim()}: ` : '';
        return sanitizePreviewText(`${speaker}${bodyText}`, maxLen);
    }
    const last = floorRecords[floorRecords.length - 1];
    return sanitizePreviewText(last?.name ? `${last.name}` : '', maxLen);
}

/**
 * 读取 `chat_metadata` 清单中的单个键实际值（兼容单 blob 哈希与二级 `__tlSubCas` 拆分对象）。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {any} entry
 * @param {Map<string, Buffer>} rawCache
 * @returns {any}
 */
function resolveMetaEntryValue(db, entry, rawCache) {
    if (typeof entry === 'string') {
        return getBlobJson(db, entry, rawCache);
    }
    if (entry && typeof entry === 'object' && entry.__tlSubCas === 1 && entry.entries && typeof entry.entries === 'object') {
        const out = {};
        for (const [subKey, subHash] of Object.entries(entry.entries)) {
            if (typeof subHash === 'string') {
                out[subKey] = getBlobJson(db, subHash, rawCache);
            }
        }
        return out;
    }
    return undefined;
}

/**
 * 将变量值格式化为紧凑字符串摘要（单值截断 <= 120 字符，防大对象撑爆 Diff 响应）。
 * @param {any} val
 * @param {number} [maxLen]
 * @returns {string | null}
 */
function formatCompactVarValue(val, maxLen = 120) {
    if (val === undefined) {
        return null;
    }
    if (val === null) {
        return 'null';
    }
    if (typeof val === 'string') {
        return sanitizePreviewText(val, maxLen);
    }
    if (typeof val === 'number' || typeof val === 'boolean') {
        return String(val);
    }
    try {
        return sanitizePreviewText(JSON.stringify(val), maxLen);
    } catch {
        return sanitizePreviewText(String(val), maxLen);
    }
}

/**
 * 检测当前提交与上一提交的语义差异（纯状态更新 / 末楼 swipe 新增 / 切换 swipe / 截断 / 分叉等）。
 * @param {object[] | null} prevRecords
 * @param {object[]} newRecords
 * @param {{ prevMetaHash?: string | null, newMetaHash: string, prevSidecarHash?: string | null, newSidecarHash: string }} hashes
 * @returns {object}
 */
function analyzeDiffSemantics(prevRecords, newRecords, hashes) {
    if (!Array.isArray(prevRecords)) {
        return {
            hasPrev: false,
            identicalAll: false,
            stateOnly: false,
            floorDelta: newRecords.length,
            tailSwipeAdded: false,
            tailSwipeSwitched: false,
            divergedFloor: -1,
            divergedBySwipeChange: false,
        };
    }

    const prevLen = prevRecords.length;
    const newLen = newRecords.length;
    const floorDelta = newLen - prevLen;

    if (prevLen === newLen) {
        let sameFloorHashes = true;
        let sameContentAndActiveSwipe = true;
        let sameSwipeCounts = true;
        let firstContentDiff = -1;
        let onlyTailChanged = true;

        for (let i = 0; i < newLen; i++) {
            const p = prevRecords[i];
            const n = newRecords[i];
            if (p.floorHash !== n.floorHash) {
                sameFloorHashes = false;
                if (i !== newLen - 1) {
                    onlyTailChanged = false;
                }
            }
            if (p.contentHash !== n.contentHash || p.activeSwipeHash !== n.activeSwipeHash) {
                sameContentAndActiveSwipe = false;
                if (firstContentDiff === -1) firstContentDiff = i;
            }
            if (p.swipeCount !== n.swipeCount) {
                sameSwipeCounts = false;
            }
        }

        const metaSame = hashes.prevMetaHash === hashes.newMetaHash;
        const sidecarSame = hashes.prevSidecarHash === hashes.newSidecarHash;
        const identicalAll = sameFloorHashes && metaSame && sidecarSame;
        const stateOnly = !identicalAll && sameContentAndActiveSwipe && sameSwipeCounts;

        let tailSwipeAdded = false;
        let tailSwipeSwitched = false;
        if (onlyTailChanged && newLen > 0) {
            const pTail = prevRecords[newLen - 1];
            const nTail = newRecords[newLen - 1];
            if (nTail.swipeCount > pTail.swipeCount) {
                tailSwipeAdded = true;
            } else if (nTail.swipeCount === pTail.swipeCount && nTail.activeSwipeId !== pTail.activeSwipeId) {
                tailSwipeSwitched = true;
            }
        }

        return {
            hasPrev: true,
            identicalAll,
            stateOnly,
            floorDelta: 0,
            tailSwipeAdded,
            tailSwipeSwitched,
            divergedFloor: firstContentDiff,
            divergedBySwipeChange: false,
        };
    }

    // 楼层数变化：检测公共前缀是否在前段出现“选了不同 swipe 后继续往下聊”
    const minLen = Math.min(prevLen, newLen);
    let divergedFloor = -1;
    let divergedBySwipeChange = false;
    for (let i = 0; i < minLen; i++) {
        const p = prevRecords[i];
        const n = newRecords[i];
        if (p.contentHash !== n.contentHash || p.activeSwipeHash !== n.activeSwipeHash) {
            divergedFloor = i;
            // 判断是否同楼层不同 swipe（swipeHashes 有交集或均存在 swipes 且 swipe_id 变化）
            const pSwipeSet = new Set(p.swipeHashes || []);
            const hasOverlap = (n.swipeHashes || []).some((h) => pSwipeSet.has(h));
            if (hasOverlap || (p.swipeCount > 1 && n.swipeCount > 1 && p.activeSwipeId !== n.activeSwipeId)) {
                divergedBySwipeChange = true;
            }
            break;
        }
    }

    return {
        hasPrev: true,
        identicalAll: false,
        stateOnly: false,
        floorDelta,
        tailSwipeAdded: false,
        tailSwipeSwitched: false,
        divergedFloor,
        divergedBySwipeChange,
    };
}

/**
 * 将一次已写入 CAS 的快照提交到双层 DAG（`commits` + `branches` + `checkpoints`），
 * 完整实现 Regenerate 兄弟分支、Swipe 候选态、旧 Swipe 续聊惰性分叉、删楼截断保护与家族树归并。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {object} params
 * @returns {{ commit: object, branch: object, checkpoint: object | null, skipped: boolean }}
 */
export function recordDagCommit(db, params) {
    const {
        sessionKey,
        familyId,
        chatName,
        kind,
        opReason,
        opTurnId,
        integrity,
        metaManifestHash,
        floorListHash,
        sidecarManifestHash,
        floorRecords,
        mainChat,
        pinned: explicitPinned,
        label: explicitLabel,
        note: explicitNote,
        isCheckpoint,
        forceSnapshot,
        now,
    } = params;

    pruneExpiredPendingRegens(now);
    const rawCache = new Map();

    // 查找当前聊天活跃分支与上一次提交
    let activeBranch = getActiveBranchForChat(db, chatName);
    let prevHead = activeBranch
        ? db.get('SELECT * FROM commits WHERE id = ?', activeBranch.head_commit_id)
        : null;
    let prevRecords = null;
    if (prevHead) {
        try {
            prevRecords = getBlobJson(db, prevHead.floor_list_hash, rawCache);
        } catch {
            prevRecords = null;
        }
    }

    const diff = analyzeDiffSemantics(prevRecords, floorRecords, {
        prevMetaHash: prevHead?.meta_manifest_hash || null,
        newMetaHash: metaManifestHash,
        prevSidecarHash: prevHead?.sidecar_manifest_hash || null,
        newSidecarHash: sidecarManifestHash,
    });

    // 若内容、元数据与 sidecar 完全一致，且并非显式置顶/检查点/删除保护，直接幂等跳过防刷屏
    const mustRecord = Boolean(
        forceSnapshot
        || explicitPinned
        || isCheckpoint
        || kind === 'delete'
        || opReason === 'checkpoint'
        || opReason === 'pre_restore',
    );
    if (diff.identicalAll && !mustRecord && prevHead && activeBranch) {
        return { commit: prevHead, branch: activeBranch, checkpoint: null, skipped: true };
    }

    const pendingRegen = pendingRegenMap.get(sessionKey) || null;
    const isAutosave = opReason === 'edit_autosave' ? 1 : 0;
    const isAutoSwipe = opReason === 'auto_swipe' ? 1 : 0;
    let isStateOnly = (diff.stateOnly || kind === 'state_change' || kind === 'state_delete') ? 1 : 0;
    let opKind = kind || 'save';
    let pinned = explicitPinned ? 1 : 0;
    let label = explicitLabel ? String(explicitLabel).slice(0, 120) : null;
    let parentId = prevHead ? prevHead.id : null;
    let forkFloor = null;
    let targetBranch = activeBranch;

    if (kind === 'delete') {
        pinned = 1;
        label = label || '删除前保护快照';
        opKind = 'delete';
        isStateOnly = 0;
    } else if (opReason === 'pre_restore') {
        pinned = 1;
        label = label || '回滚前安全快照';
        opKind = 'pre_restore';
        isStateOnly = 0;
    } else if (opReason === 'checkpoint' || isCheckpoint) {
        pinned = 1;
        opKind = 'checkpoint';
        isStateOnly = 0;
    }

    // ===== 场景 1：首次见到该聊天（新主聊或原生 Branch/Checkpoint 新 `.jsonl`） =====
    if (!targetBranch) {
        const familyMatch = findFamilyForkParent(db, floorRecords, mainChat, rawCache);
        const commitId = makeId('c');
        const branchId = makeId('b');
        const branchKind = opReason === 'branch'
            ? 'manual'
            : (opReason === 'checkpoint' ? 'checkpoint' : (familyMatch ? 'manual' : 'main'));
        const branchName = chatName || '主时间线';

        parentId = familyMatch ? familyMatch.forkCommitId : null;
        forkFloor = familyMatch ? familyMatch.forkFloor : null;

        db.run(
            `INSERT INTO commits(
                id, chat_name, branch_id, parent_id, fork_floor, op_kind, op_reason, op_turn_id,
                integrity, meta_manifest_hash, floor_list_hash, sidecar_manifest_hash,
                floor_count, preview_text, is_state_only, is_autosave, is_auto_swipe, pinned, label, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            commitId,
            chatName,
            branchId,
            parentId,
            forkFloor,
            opKind,
            opReason || null,
            opTurnId || null,
            integrity || null,
            metaManifestHash,
            floorListHash,
            sidecarManifestHash,
            floorRecords.length,
            getTailPreview(floorRecords),
            isStateOnly,
            isAutosave,
            isAutoSwipe,
            pinned,
            label,
            now,
        );

        db.run(
            `INSERT INTO branches(
                id, chat_family, chat_name, name, head_commit_id, root_commit_id,
                fork_from_branch_id, fork_from_commit_id, fork_floor,
                branch_kind, is_auto, is_archived, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            branchId,
            familyId,
            chatName,
            branchName,
            commitId,
            commitId,
            familyMatch ? familyMatch.parentBranch.id : null,
            familyMatch ? familyMatch.forkCommitId : null,
            forkFloor,
            branchKind,
            0,
            0,
            now,
            now,
        );

        let checkpoint = null;
        if (opReason === 'checkpoint' || isCheckpoint) {
            const cpId = makeId('cp');
            const cpName = label || `检查点 @F${floorRecords.length}`;
            db.run(
                `INSERT INTO checkpoints(id, commit_id, floor_index, name, note, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                cpId,
                commitId,
                Math.max(0, floorRecords.length - 1),
                cpName,
                explicitNote || null,
                now,
            );
            checkpoint = db.get('SELECT * FROM checkpoints WHERE id = ?', cpId);
        }

        return {
            commit: db.get('SELECT * FROM commits WHERE id = ?', commitId),
            branch: db.get('SELECT * FROM branches WHERE id = ?', branchId),
            checkpoint,
            skipped: false,
        };
    }

    // ===== 场景 2：优先尝试闭合 Pending Regenerate（精确 opTurnId 或 10 分钟同楼位 AI 追加降级） =====
    let closedRegen = false;
    if (pendingRegen) {
        const withinWindow = (now - pendingRegen.createdAt) <= REGEN_PAIR_WINDOW_MS;
        const turnMatches = Boolean(pendingRegen.turnId && opTurnId && pendingRegen.turnId === opTurnId);
        const prefixMatches = floorRecords.length === pendingRegen.floorIndex + 1
            && computePrefixContentHash(floorRecords, pendingRegen.floorIndex) === pendingRegen.basePrefixHash;
        const tailIsAi = floorRecords.length > pendingRegen.floorIndex
            && !floorRecords[pendingRegen.floorIndex].isUser;

        const isRegenReply = withinWindow && (
            (opReason === 'regen_reply' && (turnMatches || !pendingRegen.turnId || prefixMatches))
            || ((!opReason || opReason === 'ws_server_persisted' || opReason === 'ai_reply') && prefixMatches && tailIsAi)
        );

        if (isRegenReply) {
            pendingRegenMap.delete(sessionKey);
            closedRegen = true;
            opKind = 'regen_reply';
            isStateOnly = 0;

            // 计算已有 Regen 分支序号
            const regenCountRow = db.get('SELECT COUNT(*) AS cnt FROM branches WHERE branch_kind = \'regen\'');
            const regenSeq = Number(regenCountRow?.cnt || 0) + 1;
            const regenBranchId = makeId('b');
            const forkBaseCommitId = pendingRegen.forkBaseCommitId || pendingRegen.delCommitId || pendingRegen.oldCommitId;

            // 将旧回复立刻挂成可见兄弟分支叶 `Regen #N`
            db.run(
                `INSERT INTO branches(
                    id, chat_family, chat_name, name, head_commit_id, root_commit_id,
                    fork_from_branch_id, fork_from_commit_id, fork_floor,
                    branch_kind, is_auto, is_archived, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                regenBranchId,
                familyId,
                chatName,
                `Regen #${regenSeq}`,
                pendingRegen.oldCommitId,
                pendingRegen.oldCommitId,
                targetBranch.id,
                forkBaseCommitId,
                pendingRegen.floorIndex,
                'regen',
                1,
                1,
                now,
                now,
            );
            // 将旧回复 commit 归属到该 Regen 兄弟分支，并修正其父节点为分叉基点
            db.run(
                'UPDATE commits SET branch_id = ?, fork_floor = ? WHERE id = ?',
                regenBranchId,
                pendingRegen.floorIndex,
                pendingRegen.oldCommitId,
            );

            // 新回复直接从分叉基点向前推进当前主分支
            parentId = forkBaseCommitId;
            forkFloor = pendingRegen.floorIndex;
        } else {
            // 未能闭合为 regen_reply（例如用户只是删了末楼然后发送了新用户消息），把旧末楼升级为截断归档分支保命
            pendingRegenMap.delete(sessionKey);
            const archiveBranchId = makeId('b');
            db.run(
                `INSERT INTO branches(
                    id, chat_family, chat_name, name, head_commit_id, root_commit_id,
                    fork_from_branch_id, fork_from_commit_id, fork_floor,
                    branch_kind, is_auto, is_archived, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                archiveBranchId,
                familyId,
                chatName,
                `截断前 @F${pendingRegen.floorIndex}`,
                pendingRegen.oldCommitId,
                pendingRegen.oldCommitId,
                targetBranch.id,
                pendingRegen.forkBaseCommitId || pendingRegen.oldCommitId,
                pendingRegen.floorIndex,
                'truncate_archive',
                1,
                1,
                now,
                now,
            );
        }
    }

    // ===== 场景 3：检测进入 Pending Regenerate（删末楼重 roll 第一步） =====
    if (!closedRegen && diff.hasPrev && diff.floorDelta === -1 && prevRecords && prevRecords.length >= 1) {
        const deletedTail = prevRecords[prevRecords.length - 1];
        const prefixIntact = computeCommonPrefixLength(prevRecords, floorRecords) === floorRecords.length;
        const explicitRegenRemove = opReason === 'regen_remove';
        const headlessRegenRemove = !opReason && prefixIntact && !deletedTail.isUser;

        if (explicitRegenRemove || headlessRegenRemove) {
            opKind = 'regen_remove';
            isStateOnly = 0;
            // 查找删前那一楼的父 commit 作为真正分叉锚点
            const forkBaseCommitId = prevHead.parent_id
                ? findAncestorCommitAtFloorCount(db, prevHead.parent_id, floorRecords.length)
                : prevHead.id;

            const delCommitId = makeId('c');
            db.run(
                `INSERT INTO commits(
                    id, chat_name, branch_id, parent_id, fork_floor, op_kind, op_reason, op_turn_id,
                    integrity, meta_manifest_hash, floor_list_hash, sidecar_manifest_hash,
                    floor_count, preview_text, is_state_only, is_autosave, is_auto_swipe, pinned, label, created_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                delCommitId,
                chatName,
                targetBranch.id,
                forkBaseCommitId,
                floorRecords.length,
                opKind,
                opReason || null,
                opTurnId || null,
                integrity || null,
                metaManifestHash,
                floorListHash,
                sidecarManifestHash,
                floorRecords.length,
                getTailPreview(floorRecords),
                0,
                0,
                0,
                pinned,
                label,
                now,
            );

            // 注意：暂不覆写 targetBranch.head_commit_id 或先指向 delCommitId，并记录 pendingRegen
            db.run(
                'UPDATE branches SET head_commit_id = ?, updated_at = ? WHERE id = ?',
                delCommitId,
                now,
                targetBranch.id,
            );

            pendingRegenMap.set(sessionKey, {
                turnId: opTurnId || null,
                oldCommitId: prevHead.id,
                oldBranchId: targetBranch.id,
                forkBaseCommitId,
                delCommitId,
                floorIndex: floorRecords.length,
                basePrefixHash: computePrefixContentHash(floorRecords, floorRecords.length),
                createdAt: now,
            });

            return {
                commit: db.get('SELECT * FROM commits WHERE id = ?', delCommitId),
                branch: db.get('SELECT * FROM branches WHERE id = ?', targetBranch.id),
                checkpoint: null,
                skipped: false,
            };
        }
    }

    // ===== 场景 4：删楼 / 截断历史楼层（非 regen_remove）自动封存原完整分支 =====
    if (!closedRegen && diff.hasPrev && diff.floorDelta < 0 && kind !== 'delete' && opReason !== 'pre_restore') {
        opKind = opReason === 'delete' ? 'delete_floor' : 'truncate';
        isStateOnly = 0;
        const keptFloors = floorRecords.length;
        const forkBaseCommitId = findAncestorCommitAtFloorCount(db, prevHead.id, keptFloors);

        // 封存原完整分支（保留 1..oldCount 全部楼层，绝不丢失）
        const archiveBranchId = makeId('b');
        db.run(
            `INSERT INTO branches(
                id, chat_family, chat_name, name, head_commit_id, root_commit_id,
                fork_from_branch_id, fork_from_commit_id, fork_floor,
                branch_kind, is_auto, is_archived, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            archiveBranchId,
            familyId,
            chatName,
            `截断前 @F${keptFloors}`,
            prevHead.id,
            prevHead.id,
            targetBranch.id,
            forkBaseCommitId,
            keptFloors,
            'truncate_archive',
            1,
            1,
            now,
            now,
        );
        parentId = forkBaseCommitId;
        forkFloor = keptFloors;
    } else if (!closedRegen && diff.hasPrev && diff.tailSwipeAdded) {
        // ===== 场景 5：末楼新增 Swipe 候选（不开新分支，独立 commit 供 smart 聚类 / strict 展开） =====
        opKind = isAutoSwipe ? 'auto_swipe' : 'swipe_new';
        isStateOnly = 0;
    } else if (!closedRegen && diff.hasPrev && diff.tailSwipeSwitched) {
        // ===== 场景 6：末楼仅切换 Swipe 浏览（不开新分支） =====
        opKind = 'swipe_switch';
        isStateOnly = 0;
    } else if (
        !closedRegen
        && diff.hasPrev
        && diff.floorDelta > 0
        && diff.divergedFloor >= 0
        && diff.divergedBySwipeChange
    ) {
        // ===== 场景 7：切回旧 Swipe 后继续往下发新楼 -> 惰性分叉 =====
        opKind = 'swipe_fork';
        isStateOnly = 0;
        const divFloor = diff.divergedFloor;
        const forkBaseCommitId = findAncestorCommitAtFloorCount(db, prevHead.id, divFloor);
        const swipeDisplayIdx = (floorRecords[divFloor]?.activeSwipeId ?? 0) + 1;

        // 封存原分支保留旧路径
        db.run('UPDATE branches SET is_archived = 1, updated_at = ? WHERE id = ?', now, targetBranch.id);

        // 派生新活跃分支 `Auto · F{K} · S{idx}`
        const newBranchId = makeId('b');
        const newCommitId = makeId('c');
        const autoName = `Auto · F${divFloor + 1} · S${swipeDisplayIdx} · ${formatShortTime(now)}`;

        db.run(
            `INSERT INTO commits(
                id, chat_name, branch_id, parent_id, fork_floor, op_kind, op_reason, op_turn_id,
                integrity, meta_manifest_hash, floor_list_hash, sidecar_manifest_hash,
                floor_count, preview_text, is_state_only, is_autosave, is_auto_swipe, pinned, label, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            newCommitId,
            chatName,
            newBranchId,
            forkBaseCommitId,
            divFloor,
            opKind,
            opReason || null,
            opTurnId || null,
            integrity || null,
            metaManifestHash,
            floorListHash,
            sidecarManifestHash,
            floorRecords.length,
            getTailPreview(floorRecords),
            0,
            isAutosave,
            0,
            pinned,
            label,
            now,
        );

        db.run(
            `INSERT INTO branches(
                id, chat_family, chat_name, name, head_commit_id, root_commit_id,
                fork_from_branch_id, fork_from_commit_id, fork_floor,
                branch_kind, is_auto, is_archived, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            newBranchId,
            familyId,
            chatName,
            autoName,
            newCommitId,
            newCommitId,
            targetBranch.id,
            forkBaseCommitId,
            divFloor,
            'auto_swipe_fork',
            1,
            0,
            now,
            now,
        );

        return {
            commit: db.get('SELECT * FROM commits WHERE id = ?', newCommitId),
            branch: db.get('SELECT * FROM branches WHERE id = ?', newBranchId),
            checkpoint: null,
            skipped: false,
        };
    } else if (!closedRegen && diff.hasPrev && diff.floorDelta > 0 && prevHead?.op_kind === 'swipe_switch') {
        // 补充场景 7b：前一步刚对末楼 K 切回旧 swipe（swipe_switch），本步立刻继续往下发了新第 K+1' 楼；
        // 检查库内是否已有其他分支/旧提交在第 K 楼选过不同 swipe 且已经继续往下聊过，若是则自动分叉留存！
        const prevFloorIdx = prevRecords.length - 1;
        const curSwipeHash = floorRecords[prevFloorIdx]?.activeSwipeHash;
        const existingSiblings = db.all(
            `SELECT id, floor_list_hash, branch_id FROM commits
             WHERE chat_name = ? AND floor_count > ? AND id != ?
             ORDER BY created_at DESC, rowid DESC LIMIT 20`,
            chatName,
            prevRecords.length,
            prevHead.id,
        );
        for (const sib of existingSiblings) {
            let sibRecords;
            try {
                sibRecords = getBlobJson(db, sib.floor_list_hash, rawCache);
            } catch {
                continue;
            }
            if (
                Array.isArray(sibRecords)
                && sibRecords.length > prevFloorIdx
                && sibRecords[prevFloorIdx].activeSwipeHash !== curSwipeHash
                && computeCommonPrefixLength(sibRecords.slice(0, prevFloorIdx), floorRecords.slice(0, prevFloorIdx)) === prevFloorIdx
            ) {
                // 确认发生了“在旧 swipe 上走出第二条新剧情线”，派生命名自动分支
                const swipeDisplayIdx = (floorRecords[prevFloorIdx]?.activeSwipeId ?? 0) + 1;
                const newBranchId = makeId('b');
                const newCommitId = makeId('c');
                const autoName = `Auto · F${prevFloorIdx + 1} · S${swipeDisplayIdx} · ${formatShortTime(now)}`;

                db.run('UPDATE branches SET is_archived = 1, updated_at = ? WHERE id = ?', now, targetBranch.id);
                db.run(
                    `INSERT INTO commits(
                        id, chat_name, branch_id, parent_id, fork_floor, op_kind, op_reason, op_turn_id,
                        integrity, meta_manifest_hash, floor_list_hash, sidecar_manifest_hash,
                        floor_count, preview_text, is_state_only, is_autosave, is_auto_swipe, pinned, label, created_at
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    newCommitId,
                    chatName,
                    newBranchId,
                    prevHead.id,
                    prevFloorIdx,
                    'swipe_fork',
                    opReason || null,
                    opTurnId || null,
                    integrity || null,
                    metaManifestHash,
                    floorListHash,
                    sidecarManifestHash,
                    floorRecords.length,
                    getTailPreview(floorRecords),
                    0,
                    isAutosave,
                    0,
                    pinned,
                    label,
                    now,
                );
                db.run(
                    `INSERT INTO branches(
                        id, chat_family, chat_name, name, head_commit_id, root_commit_id,
                        fork_from_branch_id, fork_from_commit_id, fork_floor,
                        branch_kind, is_auto, is_archived, created_at, updated_at
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    newBranchId,
                    familyId,
                    chatName,
                    autoName,
                    newCommitId,
                    newCommitId,
                    targetBranch.id,
                    prevHead.id,
                    prevFloorIdx,
                    'auto_swipe_fork',
                    1,
                    0,
                    now,
                    now,
                );
                return {
                    commit: db.get('SELECT * FROM commits WHERE id = ?', newCommitId),
                    branch: db.get('SELECT * FROM branches WHERE id = ?', newBranchId),
                    checkpoint: null,
                    skipped: false,
                };
            }
        }
    }

    // ===== 常规提交推进当前活跃分支 =====
    const commitId = makeId('c');
    db.run(
        `INSERT INTO commits(
            id, chat_name, branch_id, parent_id, fork_floor, op_kind, op_reason, op_turn_id,
            integrity, meta_manifest_hash, floor_list_hash, sidecar_manifest_hash,
            floor_count, preview_text, is_state_only, is_autosave, is_auto_swipe, pinned, label, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        commitId,
        chatName,
        targetBranch.id,
        parentId,
        forkFloor,
        opKind,
        opReason || null,
        opTurnId || null,
        integrity || null,
        metaManifestHash,
        floorListHash,
        sidecarManifestHash,
        floorRecords.length,
        getTailPreview(floorRecords),
        isStateOnly,
        isAutosave,
        isAutoSwipe,
        pinned,
        label,
        now,
    );

    db.run(
        'UPDATE branches SET head_commit_id = ?, updated_at = ? WHERE id = ?',
        commitId,
        now,
        targetBranch.id,
    );

    let checkpoint = null;
    if (opReason === 'checkpoint' || isCheckpoint) {
        const cpId = makeId('cp');
        const cpName = label || `检查点 @F${floorRecords.length}`;
        db.run(
            `INSERT INTO checkpoints(id, commit_id, floor_index, name, note, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            cpId,
            commitId,
            Math.max(0, floorRecords.length - 1),
            cpName,
            explicitNote || null,
            now,
        );
        checkpoint = db.get('SELECT * FROM checkpoints WHERE id = ?', cpId);
    }

    return {
        commit: db.get('SELECT * FROM commits WHERE id = ?', commitId),
        branch: db.get('SELECT * FROM branches WHERE id = ?', targetBranch.id),
        checkpoint,
        skipped: false,
    };
}

/**
 * 格式化数据库分支行为前端契约格式。
 * @param {any} row
 * @returns {object}
 */
export function formatBranchRow(row) {
    return {
        id: row.id,
        chatFamily: row.chat_family,
        chatName: row.chat_name,
        name: row.name,
        headCommitId: row.head_commit_id,
        rootCommitId: row.root_commit_id,
        forkFromBranchId: row.fork_from_branch_id || null,
        forkFromCommitId: row.fork_from_commit_id || null,
        forkFloor: row.fork_floor ?? null,
        branchKind: row.branch_kind,
        isAuto: Boolean(row.is_auto),
        isArchived: Boolean(row.is_archived),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

/**
 * 格式化数据库检查点行为前端契约格式。
 * @param {any} row
 * @returns {object}
 */
export function formatCheckpointRow(row) {
    return {
        id: row.id,
        commitId: row.commit_id,
        floorIndex: row.floor_index ?? null,
        name: row.name,
        note: row.note || '',
        createdAt: row.created_at,
    };
}

/**
 * 格式化数据库提交行为前端契约格式。
 * @param {any} row
 * @param {{ checkpointCount?: number, isBranchHead?: boolean, swipeClusterId?: string | null, parentId?: string | null, previewText?: string }} [extra]
 * @returns {object}
 */
export function formatCommitRow(row, extra = {}) {
    const resolvedParentId = Object.prototype.hasOwnProperty.call(extra, 'parentId')
        ? (extra.parentId || null)
        : (row.parent_id || null);
    const resolvedPreview = Object.prototype.hasOwnProperty.call(extra, 'previewText')
        ? String(extra.previewText || '')
        : String(row.preview_text || '');
    return {
        id: row.id,
        chatName: row.chat_name,
        branchId: row.branch_id || null,
        parentId: resolvedParentId,
        forkFloor: row.fork_floor ?? null,
        opKind: row.op_kind,
        opReason: row.op_reason || null,
        opTurnId: row.op_turn_id || null,
        integrity: row.integrity || null,
        floorCount: row.floor_count,
        previewText: resolvedPreview,
        isStateOnly: Boolean(row.is_state_only),
        isAutosave: Boolean(row.is_autosave),
        isAutoSwipe: Boolean(row.is_auto_swipe),
        pinned: Boolean(row.pinned),
        label: row.label || null,
        createdAt: row.created_at,
        checkpointCount: Number(extra.checkpointCount || 0),
        isBranchHead: Boolean(extra.isBranchHead),
        swipeClusterId: extra.swipeClusterId || null,
    };
}

/**
 * 按三档投影模式（`smart` / `strict` / `compact`）构建时间线与分支图数据。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {{ chatName?: string | null, mode?: 'smart' | 'strict' | 'compact', includeStateUpdates?: boolean, includeAutosave?: boolean, limit?: number }} [options]
 * @returns {{ branches: object[], commits: object[], checkpoints: object[], edges: object[], swipeClusters: object[], stats: object }}
 */
export function queryTimelineGraph(db, options = {}) {
    const mode = options.mode === 'strict' || options.mode === 'compact' ? options.mode : 'smart';
    const includeStateUpdates = Boolean(options.includeStateUpdates);
    const includeAutosave = Boolean(options.includeAutosave);
    const limit = Math.max(10, Math.min(2000, Math.floor(Number(options.limit) || 500)));
    const filterChatName = options.chatName ? String(options.chatName) : null;

    const rawBranches = filterChatName
        ? db.all('SELECT * FROM branches WHERE chat_name = ? ORDER BY updated_at DESC, rowid DESC', filterChatName)
        : db.all('SELECT * FROM branches ORDER BY updated_at DESC, rowid DESC');

    const rawCommits = filterChatName
        ? db.all('SELECT * FROM commits WHERE chat_name = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', filterChatName, limit)
        : db.all('SELECT * FROM commits ORDER BY created_at DESC, rowid DESC LIMIT ?', limit);

    const totalCommitsRow = filterChatName
        ? db.get('SELECT COUNT(*) AS cnt FROM commits WHERE chat_name = ?', filterChatName)
        : db.get('SELECT COUNT(*) AS cnt FROM commits');
    const totalCommits = Number(totalCommitsRow?.cnt || 0);

    // 按时间正序处理拓扑投影
    const commitsChrono = rawCommits.slice().reverse();
    const commitById = new Map(commitsChrono.map((c) => [c.id, c]));

    const rawCheckpoints = db.all('SELECT * FROM checkpoints ORDER BY created_at DESC, rowid DESC');
    const cpCountByCommit = new Map();
    const visibleCheckpoints = [];
    for (const cp of rawCheckpoints) {
        if (!commitById.has(cp.commit_id)) continue;
        cpCountByCommit.set(cp.commit_id, (cpCountByCommit.get(cp.commit_id) || 0) + 1);
        visibleCheckpoints.push(formatCheckpointRow(cp));
    }

    const branchById = new Map(rawBranches.map((b) => [b.id, b]));
    const branchHeadIds = new Set(rawBranches.map((b) => b.head_commit_id));
    const previewRawCache = new Map();

    /**
     * 保障任意提交与 Swipe 候选子项均有清晰可读的纯文本对话预览：
     * 优先清洗 `row.preview_text`，若旧库记录为空则惰性从 `floor_list_hash` 提取末楼真实正文。
     * @param {any} row
     * @param {number} [maxLen]
     * @returns {string}
     */
    const resolveCommitPreview = (row, maxLen = 120) => {
        const direct = sanitizePreviewText(row?.preview_text || '', maxLen);
        if (direct && !/^[^:：]+[:：]\s*$/.test(direct)) {
            return direct;
        }
        if (row?.floor_list_hash) {
            try {
                const records = getBlobJson(db, row.floor_list_hash, previewRawCache);
                const extracted = getTailPreview(records, maxLen);
                if (extracted) {
                    return extracted;
                }
            } catch {
                // 忽略个别历史记录读取异常，降级回原文本
            }
        }
        return direct;
    };

    // 判断哪些提交需要被折叠（过滤 state_only / autosave / regen_remove / swipe 聚类）
    const hiddenIds = new Set();
    /** @type {Map<string, { id: string, branchId: string | null, chatName: string, floorIndex: number, anchorCommitId: string | null, headCommitId: string, count: number, autoSwipeCount: number, commits: object[] }>} */
    const clusterMap = new Map();
    const clusterIdByCommit = new Map();

    // 在 compact 模式下，未继续往下聊的单叶 Regen 分支也聚入 swipeClusters
    const compactFoldedRegenBranchIds = new Set();
    if (mode === 'compact') {
        for (const b of rawBranches) {
            if (b.branch_kind === 'regen' && b.is_auto) {
                const branchCommits = commitsChrono.filter((c) => c.branch_id === b.id);
                const hasPinned = branchCommits.some((c) => c.pinned || cpCountByCommit.has(c.id));
                if (!hasPinned && branchCommits.length <= 1) {
                    compactFoldedRegenBranchIds.add(b.id);
                }
            }
        }
    }

    for (const c of commitsChrono) {
        const isProtected = Boolean(c.pinned || cpCountByCommit.has(c.id));
        const isHead = branchHeadIds.has(c.id);

        // 中间态 regen_remove 总是隐藏（由兄弟 Regen 分支直接表达）
        if (c.op_kind === 'regen_remove' && !isProtected && !isHead) {
            hiddenIds.add(c.id);
            continue;
        }
        if (c.is_state_only && !includeStateUpdates && !isProtected && !isHead) {
            hiddenIds.add(c.id);
            continue;
        }
        if (c.is_autosave && !includeAutosave && !isProtected && !isHead) {
            hiddenIds.add(c.id);
            continue;
        }

        // 处理 Swipe 候选簇
        const isSwipeCandidate = c.op_kind === 'swipe_new' || c.op_kind === 'auto_swipe' || c.op_kind === 'swipe_switch';
        const isCompactRegenLeaf = compactFoldedRegenBranchIds.has(c.branch_id);

        if (isCompactRegenLeaf || (isSwipeCandidate && mode !== 'strict')) {
            const floorIdx = Math.max(0, (c.floor_count || 1) - 1);
            const clusterOwnerBranch = isCompactRegenLeaf
                ? (branchById.get(c.branch_id)?.fork_from_branch_id || c.branch_id)
                : c.branch_id;
            const clusterKey = `${c.chat_name}::${clusterOwnerBranch || ''}::F${floorIdx}`;
            let cluster = clusterMap.get(clusterKey);
            if (!cluster) {
                cluster = {
                    id: `cluster_${sha256Hex(clusterKey).slice(0, 10)}`,
                    branchId: clusterOwnerBranch || null,
                    chatName: c.chat_name,
                    floorIndex: floorIdx,
                    anchorCommitId: c.parent_id || c.id,
                    headCommitId: c.id,
                    count: 0,
                    autoSwipeCount: 0,
                    commits: [],
                };
                clusterMap.set(clusterKey, cluster);
            }
            cluster.count += 1;
            if (c.is_auto_swipe) {
                cluster.autoSwipeCount += 1;
            }
            cluster.headCommitId = c.id;
            cluster.commits.push(formatCommitRow(c, {
                checkpointCount: cpCountByCommit.get(c.id) || 0,
                isBranchHead: isHead,
                swipeClusterId: cluster.id,
                previewText: resolveCommitPreview(c, 80),
            }));
            clusterIdByCommit.set(c.id, cluster.id);

            // 非保护、非活跃分支 HEAD 的中间 swipe 节点在 smart/compact 下折叠进簇
            if (!isProtected && (!isHead || isCompactRegenLeaf)) {
                hiddenIds.add(c.id);
            }
        } else if (isSwipeCandidate && mode === 'strict') {
            // strict 模式：全部节点独立可见，但仍附带 cluster 元数据便于筛选
            const floorIdx = Math.max(0, (c.floor_count || 1) - 1);
            const clusterKey = `${c.chat_name}::${c.branch_id || ''}::F${floorIdx}`;
            let cluster = clusterMap.get(clusterKey);
            if (!cluster) {
                cluster = {
                    id: `cluster_${sha256Hex(clusterKey).slice(0, 10)}`,
                    branchId: c.branch_id || null,
                    chatName: c.chat_name,
                    floorIndex: floorIdx,
                    anchorCommitId: c.parent_id || c.id,
                    headCommitId: c.id,
                    count: 0,
                    autoSwipeCount: 0,
                    commits: [],
                };
                clusterMap.set(clusterKey, cluster);
            }
            cluster.count += 1;
            if (c.is_auto_swipe) cluster.autoSwipeCount += 1;
            cluster.headCommitId = c.id;
            cluster.commits.push(formatCommitRow(c, {
                checkpointCount: cpCountByCommit.get(c.id) || 0,
                isBranchHead: isHead,
                swipeClusterId: cluster.id,
                previewText: resolveCommitPreview(c, 80),
            }));
            clusterIdByCommit.set(c.id, cluster.id);
        }
    }

    /**
     * 沿全量父链（先查本次加载的 `commitById`，超出 `limit` 或跨 `chat_name` 时按需查库缓存）
     * 向上追溯直到命中最近的可见提交，防止隐藏 `is_state_only`/`edit_autosave`/`regen_remove`/Swipe 簇节点后出现断边或孤立子树。
     */
    const dbParentCache = new Map();
    const lookupParentId = (commitId) => {
        const local = commitById.get(commitId);
        if (local) {
            return local.parent_id || null;
        }
        if (dbParentCache.has(commitId)) {
            return dbParentCache.get(commitId);
        }
        const row = db.get('SELECT parent_id FROM commits WHERE id = ?', commitId);
        const pid = row?.parent_id || null;
        dbParentCache.set(commitId, pid);
        return pid;
    };

    const resolveVisibleAncestor = (startId, excludeId = null) => {
        const visited = new Set();
        if (excludeId) {
            visited.add(excludeId);
        }
        let cur = startId || null;
        while (cur) {
            if (visited.has(cur)) return null;
            visited.add(cur);
            if (commitById.has(cur) && !hiddenIds.has(cur)) {
                return cur;
            }
            cur = lookupParentId(cur);
        }
        return null;
    };

    const visibleCommits = [];
    const edges = [];
    const edgeDedup = new Set();

    for (const c of commitsChrono) {
        if (hiddenIds.has(c.id)) continue;

        const branchMeta = branchById.get(c.branch_id);
        let visParent = resolveVisibleAncestor(c.parent_id, c.id);
        if (!visParent && branchMeta && branchMeta.root_commit_id === c.id && branchMeta.fork_from_commit_id) {
            visParent = resolveVisibleAncestor(branchMeta.fork_from_commit_id, c.id);
        }

        // 将可见提交的 parentId 同步桥接到最近可见祖先，确保前端按 parentId 布局与绘边零断链
        visibleCommits.push(formatCommitRow(c, {
            checkpointCount: cpCountByCommit.get(c.id) || 0,
            isBranchHead: branchHeadIds.has(c.id),
            swipeClusterId: clusterIdByCommit.get(c.id) || null,
            parentId: visParent,
            previewText: resolveCommitPreview(c, 120),
        }));

        if (visParent && visParent !== c.id) {
            const parentCommit = commitById.get(visParent);
            const isFork = parentCommit && parentCommit.branch_id !== c.branch_id;
            let edgeKind = 'normal';
            if (branchMeta?.branch_kind === 'regen' && isFork) {
                edgeKind = 'regen';
            } else if (isFork) {
                edgeKind = 'fork';
            } else if (c.op_kind === 'swipe_new' || c.op_kind === 'auto_swipe') {
                edgeKind = 'swipe';
            }
            const edgeId = `e_${visParent}_${c.id}`;
            if (!edgeDedup.has(edgeId)) {
                edgeDedup.add(edgeId);
                edges.push({
                    id: edgeId,
                    source: visParent,
                    target: c.id,
                    kind: edgeKind,
                });
            }
        }
    }

    const visibleCommitIdSet = new Set(visibleCommits.map((c) => c.id));

    const visibleBranches = rawBranches
        .filter((b) => !compactFoldedRegenBranchIds.has(b.id))
        .map((b) => {
            const formatted = formatBranchRow(b);
            if (formatted.forkFromCommitId && !visibleCommitIdSet.has(formatted.forkFromCommitId)) {
                formatted.forkFromCommitId = resolveVisibleAncestor(formatted.forkFromCommitId, formatted.headCommitId);
            }
            if (formatted.rootCommitId && !visibleCommitIdSet.has(formatted.rootCommitId)) {
                formatted.rootCommitId = resolveVisibleAncestor(formatted.rootCommitId) || formatted.headCommitId;
            }
            return formatted;
        });

    // 修正每个 swipeCluster 的 anchorCommitId 到最近可见节点，保证簇始终挂载在可见节点上，并提供 items 别名
    const swipeClusters = Array.from(clusterMap.values()).map((cl) => {
        const resolvedAnchor = resolveVisibleAncestor(cl.anchorCommitId)
            || (visibleCommitIdSet.has(cl.headCommitId) ? cl.headCommitId : resolveVisibleAncestor(cl.headCommitId));
        return {
            ...cl,
            anchorCommitId: resolvedAnchor || cl.headCommitId,
            items: cl.commits,
        };
    });

    return {
        branches: visibleBranches,
        commits: visibleCommits,
        checkpoints: visibleCheckpoints,
        edges,
        swipeClusters,
        stats: {
            totalCommits,
            visibleCommits: visibleCommits.length,
            totalBranches: visibleBranches.length,
            totalCheckpoints: visibleCheckpoints.length,
            mode,
            truncated: totalCommits > rawCommits.length,
        },
    };
}

/**
 * 100% 无损重构某个历史提交对应的 `{ commit, header, body, sidecars }`。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {string} commitId
 * @returns {{ commit: object, header: object, body: object[], sidecars: Record<string, any> }}
 */
function createTimelineNotFoundError(message) {
    const err = new Error(message);
    err.code = 'TIMELINE_NOT_FOUND';
    err.status = 404;
    return err;
}

export function reconstructCommitFromDb(db, commitId) {
    const row = db.get('SELECT * FROM commits WHERE id = ?', commitId);
    if (!row) {
        throw createTimelineNotFoundError(`timeline: 找不到指定的历史提交 (${commitId})`);
    }
    const rawCache = new Map();
    const header = reconstructHeader(db, row.meta_manifest_hash, row.integrity, rawCache);
    const floorRecords = getBlobJson(db, row.floor_list_hash, rawCache);
    const body = Array.isArray(floorRecords)
        ? floorRecords.map((rec) => reconstructFloor(db, rec, rawCache))
        : [];
    const sidecars = reconstructSidecars(db, row.sidecar_manifest_hash, rawCache);

    return {
        commit: formatCommitRow(row),
        header,
        body,
        sidecars,
    };
}

/**
 * 分页查询单个提交的详情（楼层摘要、正文、swipes、变量字段清单、metadata 键与 sidecar 命名空间）。
 * 每楼均返回 `preview`（前 260 字纯文本）与 `mesLength`；当 `previewOnly === true` 时仅返回轻量预览不回传全文。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {string} commitId
 * @param {{ floorOffset?: number, floorLimit?: number, previewOnly?: boolean }} [options]
 * @returns {object}
 */
export function queryCommitDetail(db, commitId, options = {}) {
    const row = db.get('SELECT * FROM commits WHERE id = ?', commitId);
    if (!row) {
        throw createTimelineNotFoundError(`timeline: 找不到指定的历史提交 (${commitId})`);
    }
    const rawCache = new Map();
    const metaManifest = getBlobJson(db, row.meta_manifest_hash, rawCache);
    const floorRecords = getBlobJson(db, row.floor_list_hash, rawCache);
    const sidecarManifest = getBlobJson(db, row.sidecar_manifest_hash, rawCache);

    const total = Array.isArray(floorRecords) ? floorRecords.length : 0;
    const offset = Math.max(0, Math.min(total, Math.floor(Number(options.floorOffset) || 0)));
    const limit = Math.max(1, Math.min(200, Math.floor(Number(options.floorLimit) || 50)));
    const previewOnly = Boolean(options.previewOnly);
    const slice = Array.isArray(floorRecords) ? floorRecords.slice(offset, offset + limit) : [];

    const floors = slice.map((rec, i) => {
        const msg = reconstructFloor(db, rec, rawCache);
        const fullMes = typeof msg.mes === 'string' ? msg.mes : '';
        const preview = sanitizePreviewText(fullMes || rec.preview || '', 260);
        return {
            floorIndex: offset + i,
            name: rec.name,
            isUser: rec.isUser,
            isSystem: rec.isSystem,
            mes: previewOnly ? preview : fullMes,
            preview,
            mesLength: fullMes.length,
            swipeId: rec.activeSwipeId,
            swipeCount: rec.swipeCount,
            largeStateKeys: Object.keys(rec.largeStateHashes || {}),
            sendDate: msg.send_date ?? null,
        };
    });

    const checkpoints = db.all('SELECT * FROM checkpoints WHERE commit_id = ? ORDER BY created_at DESC, rowid DESC', commitId)
        .map(formatCheckpointRow);

    return {
        commit: formatCommitRow(row, { checkpointCount: checkpoints.length }),
        checkpoints,
        metaKeys: Object.keys(metaManifest?.metaEntries || {}).sort(),
        floorCount: total,
        floorOffset: offset,
        floorLimit: limit,
        previewOnly,
        floors,
        sidecarNamespaces: Object.keys(sidecarManifest?.entries || {}).sort(),
    };
}

const DIFF_DEFAULT_LIMIT = 40;
const DIFF_PREVIEW_MAX_CHARS = 260;
const DIFF_MODIFIED_MAX_MES_CHARS = 24000;
const DIFF_FULL_ADD_REMOVE_MAX_FLOORS = 5;

/**
 * 按字符上限安全截断楼层对比正文，返回截断后文本与截断标记。
 * @param {string} text
 * @param {number} maxChars
 * @returns {{ text: string, truncated: boolean }}
 */
function capDiffText(text, maxChars) {
    if (text.length <= maxChars) {
        return { text, truncated: false };
    }
    return {
        text: `${text.slice(0, maxChars)}…`,
        truncated: true,
    };
}

/**
 * 对比两个提交之间的楼层、元数据与 Sidecar 差异（基于 CAS hash 跳过未变更楼层并支持分页与防爆截断，千楼跨比仍毫秒级）。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {string} fromCommitId
 * @param {string} toCommitId
 * @param {{ limit?: number, offset?: number, includeAddedRemovedFullText?: boolean, summaryOnly?: boolean }} [options]
 * @returns {object}
 */
export function computeCommitDiff(db, fromCommitId, toCommitId, options = {}) {
    const fromRow = db.get('SELECT * FROM commits WHERE id = ?', fromCommitId);
    const toRow = db.get('SELECT * FROM commits WHERE id = ?', toCommitId);
    if (!fromRow) {
        throw createTimelineNotFoundError(`timeline: 找不到源提交 (${fromCommitId})`);
    }
    if (!toRow) {
        throw createTimelineNotFoundError(`timeline: 找不到目标提交 (${toCommitId})`);
    }

    const rawCache = new Map();
    const fromRecords = getBlobJson(db, fromRow.floor_list_hash, rawCache) || [];
    const toRecords = getBlobJson(db, toRow.floor_list_hash, rawCache) || [];
    const maxLen = Math.max(fromRecords.length, toRecords.length);

    // 第一遍：纯哈希线性扫描，零解压统计总差异与分类摘要
    const diffEntries = [];
    const summary = { added: 0, removed: 0, modified: 0 };
    for (let i = 0; i < maxLen; i++) {
        const a = fromRecords[i] || null;
        const b = toRecords[i] || null;

        if (a && b && a.floorHash === b.floorHash) {
            continue;
        }
        if (!a && b) {
            summary.added += 1;
            diffEntries.push({ floorIndex: i, kind: 'added', a: null, b });
            continue;
        }
        if (a && !b) {
            summary.removed += 1;
            diffEntries.push({ floorIndex: i, kind: 'removed', a, b: null });
            continue;
        }
        summary.modified += 1;
        diffEntries.push({ floorIndex: i, kind: 'both', a, b });
    }

    const totalFloorDiffs = diffEntries.length;
    const rawLimit = options.limit === undefined ? DIFF_DEFAULT_LIMIT : Number(options.limit);
    const unlimited = rawLimit === 0 || !Number.isFinite(rawLimit) || rawLimit < 0;
    const effectiveLimit = unlimited ? totalFloorDiffs : Math.max(1, Math.min(500, Math.floor(rawLimit)));
    const offset = Math.max(0, Math.min(totalFloorDiffs, Math.floor(Number(options.offset) || 0)));
    const pageEntries = diffEntries.slice(offset, offset + effectiveLimit);
    const truncated = (offset + pageEntries.length) < totalFloorDiffs;

    const summaryOnly = Boolean(options.summaryOnly);
    const compactAddRemove = summaryOnly || (
        options.includeAddedRemovedFullText !== true
        && totalFloorDiffs > DIFF_FULL_ADD_REMOVE_MAX_FLOORS
    );

    // 第二遍：仅对当前分页窗口内的差异楼层按需解压，彻底避免千楼跨比拖爆内存与网络
    const floorDiffs = [];
    for (const entry of pageEntries) {
        const { floorIndex: i, kind, a, b } = entry;

        if (kind === 'added') {
            const msgB = reconstructFloor(db, b, rawCache);
            const fullAfter = typeof msgB.mes === 'string' ? msgB.mes : '';
            const afterPreview = sanitizePreviewText(fullAfter || b.preview || '', DIFF_PREVIEW_MAX_CHARS);
            const afterCapped = compactAddRemove
                ? { text: afterPreview, truncated: fullAfter.length > DIFF_PREVIEW_MAX_CHARS }
                : capDiffText(fullAfter, DIFF_MODIFIED_MAX_MES_CHARS);

            floorDiffs.push({
                floorIndex: i,
                changeType: 'added',
                name: b.name,
                isUser: b.isUser,
                beforeMes: null,
                afterMes: afterCapped.text,
                beforePreview: null,
                afterPreview,
                beforeChars: 0,
                afterChars: fullAfter.length,
                textTruncated: afterCapped.truncated,
                beforeSwipeId: null,
                afterSwipeId: b.activeSwipeId,
                stateChanged: true,
                changedStateKeys: Object.keys(b.largeStateHashes || {}),
            });
            continue;
        }

        if (kind === 'removed') {
            const msgA = reconstructFloor(db, a, rawCache);
            const fullBefore = typeof msgA.mes === 'string' ? msgA.mes : '';
            const beforePreview = sanitizePreviewText(fullBefore || a.preview || '', DIFF_PREVIEW_MAX_CHARS);
            const beforeCapped = compactAddRemove
                ? { text: beforePreview, truncated: fullBefore.length > DIFF_PREVIEW_MAX_CHARS }
                : capDiffText(fullBefore, DIFF_MODIFIED_MAX_MES_CHARS);

            floorDiffs.push({
                floorIndex: i,
                changeType: 'removed',
                name: a.name,
                isUser: a.isUser,
                beforeMes: beforeCapped.text,
                afterMes: null,
                beforePreview,
                afterPreview: null,
                beforeChars: fullBefore.length,
                afterChars: 0,
                textTruncated: beforeCapped.truncated,
                beforeSwipeId: a.activeSwipeId,
                afterSwipeId: null,
                stateChanged: true,
                changedStateKeys: Object.keys(a.largeStateHashes || {}),
            });
            continue;
        }

        // 两边都存在但 floorHash 不同
        const contentChanged = a.contentHash !== b.contentHash;
        const swipeChanged = a.activeSwipeHash !== b.activeSwipeHash || a.swipeCount !== b.swipeCount;
        const stateChanged = a.stateHash !== b.stateHash;

        const msgA = reconstructFloor(db, a, rawCache);
        const msgB = reconstructFloor(db, b, rawCache);

        const fullBefore = typeof msgA.mes === 'string' ? msgA.mes : '';
        const fullAfter = typeof msgB.mes === 'string' ? msgB.mes : '';
        const beforePreview = sanitizePreviewText(fullBefore || a.preview || '', DIFF_PREVIEW_MAX_CHARS);
        const afterPreview = sanitizePreviewText(fullAfter || b.preview || '', DIFF_PREVIEW_MAX_CHARS);
        const beforeCapped = summaryOnly
            ? { text: beforePreview, truncated: fullBefore.length > DIFF_PREVIEW_MAX_CHARS }
            : capDiffText(fullBefore, DIFF_MODIFIED_MAX_MES_CHARS);
        const afterCapped = summaryOnly
            ? { text: afterPreview, truncated: fullAfter.length > DIFF_PREVIEW_MAX_CHARS }
            : capDiffText(fullAfter, DIFF_MODIFIED_MAX_MES_CHARS);

        // 统计变更的大状态键和变量键
        const changedStateKeys = [];
        const allLargeKeys = new Set([
            ...Object.keys(a.largeStateHashes || {}),
            ...Object.keys(b.largeStateHashes || {}),
        ]);
        for (const k of allLargeKeys) {
            if ((a.largeStateHashes?.[k] || null) !== (b.largeStateHashes?.[k] || null)) {
                changedStateKeys.push(k);
            }
        }
        if (JSON.stringify(msgA.variables ?? null) !== JSON.stringify(msgB.variables ?? null)) {
            changedStateKeys.push('variables');
        }
        if (JSON.stringify(msgA.extra ?? null) !== JSON.stringify(msgB.extra ?? null)) {
            if (!changedStateKeys.includes('extra')) {
                changedStateKeys.push('extra');
            }
        }

        floorDiffs.push({
            floorIndex: i,
            changeType: contentChanged ? 'modified' : (swipeChanged ? 'swipe_changed' : 'state_changed'),
            name: b.name || a.name,
            isUser: b.isUser,
            beforeMes: beforeCapped.text,
            afterMes: afterCapped.text,
            beforePreview,
            afterPreview,
            beforeChars: fullBefore.length,
            afterChars: fullAfter.length,
            textTruncated: beforeCapped.truncated || afterCapped.truncated,
            beforeSwipeId: a.activeSwipeId,
            afterSwipeId: b.activeSwipeId,
            beforeSwipeCount: a.swipeCount,
            afterSwipeCount: b.swipeCount,
            stateChanged,
            changedStateKeys,
        });
    }

    // 比较 chat_metadata 顶层键差异（通过 hash 直接比对，避免解压整个 38MB Header）
    const metaChangedKeys = [];
    const variableDiffs = [];
    if (fromRow.meta_manifest_hash !== toRow.meta_manifest_hash) {
        const metaA = getBlobJson(db, fromRow.meta_manifest_hash, rawCache)?.metaEntries || {};
        const metaB = getBlobJson(db, toRow.meta_manifest_hash, rawCache)?.metaEntries || {};
        const allKeys = new Set([...Object.keys(metaA), ...Object.keys(metaB)]);
        for (const k of allKeys) {
            if (JSON.stringify(metaA[k] ?? null) !== JSON.stringify(metaB[k] ?? null)) {
                metaChangedKeys.push(k);
            }
        }
        metaChangedKeys.sort();

        // 若 chat_metadata.variables 发生变化，提取前 20 个变更顶层键的紧凑摘要（单值 <= 120 字符）
        if (metaChangedKeys.includes('variables')) {
            try {
                const rawVarsA = resolveMetaEntryValue(db, metaA.variables, rawCache);
                const rawVarsB = resolveMetaEntryValue(db, metaB.variables, rawCache);
                const objA = (rawVarsA && typeof rawVarsA === 'object' && !Array.isArray(rawVarsA)) ? rawVarsA : {};
                const objB = (rawVarsB && typeof rawVarsB === 'object' && !Array.isArray(rawVarsB)) ? rawVarsB : {};
                const varKeys = Array.from(new Set([...Object.keys(objA), ...Object.keys(objB)])).sort();
                for (const vk of varKeys) {
                    if (variableDiffs.length >= 20) break;
                    const valA = objA[vk];
                    const valB = objB[vk];
                    if (JSON.stringify(valA ?? null) === JSON.stringify(valB ?? null)
                        && Object.prototype.hasOwnProperty.call(objA, vk) === Object.prototype.hasOwnProperty.call(objB, vk)) {
                        continue;
                    }
                    variableDiffs.push({
                        key: vk,
                        before: formatCompactVarValue(valA, 120),
                        after: formatCompactVarValue(valB, 120),
                    });
                }
            } catch {
                // 变量结构异常时安全忽略，保持其余 diff 字段可用
            }
        }
    }

    // 比较 sidecar 差异
    const sidecarChangedNamespaces = [];
    if (fromRow.sidecar_manifest_hash !== toRow.sidecar_manifest_hash) {
        const scA = getBlobJson(db, fromRow.sidecar_manifest_hash, rawCache)?.entries || {};
        const scB = getBlobJson(db, toRow.sidecar_manifest_hash, rawCache)?.entries || {};
        const allNs = new Set([...Object.keys(scA), ...Object.keys(scB)]);
        for (const ns of allNs) {
            if ((scA[ns] || null) !== (scB[ns] || null)) {
                sidecarChangedNamespaces.push(ns);
            }
        }
        sidecarChangedNamespaces.sort();
    }

    return {
        fromCommit: formatCommitRow(fromRow),
        toCommit: formatCommitRow(toRow),
        floorDiffs,
        totalFloorDiffs,
        summary,
        truncated,
        offset,
        limit: effectiveLimit,
        metaChangedKeys,
        variableDiffs,
        sidecarChangedNamespaces,
    };
}
