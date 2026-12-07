import fs from 'node:fs';

import { collectCommitBlobHashes, getBlobRaw } from './cas.js';
import { CODEC_ZSTD_DICT, compressBuffer } from './codec.js';
import { getDbDiskBytes, runIncrementalVacuum } from './driver.js';

const HOT_WINDOW_MS = 24 * 60 * 60 * 1000;
const HOT_MIN_COMMITS_PER_CHAT = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 构建不可自动清理的受保护 commit ID 集合：
 * - `pinned = 1` 的 commit
 * - 被 `checkpoints` 引用的 commit
 * - 所有命名/非自动分支的 `head_commit_id` 与 `root_commit_id`
 * - 所有未归档活跃分支的 `head_commit_id`
 * - 每个聊天的最新 HEAD commit
 * @param {import('./driver.js').TimelineDbHandle} db
 * @returns {Set<string>}
 */
function buildProtectedCommitSet(db) {
    const protectedIds = new Set();

    for (const row of db.all('SELECT id FROM commits WHERE pinned = 1')) {
        protectedIds.add(row.id);
    }
    for (const row of db.all('SELECT DISTINCT commit_id FROM checkpoints')) {
        protectedIds.add(row.commit_id);
    }
    for (const row of db.all('SELECT head_commit_id, is_auto, is_archived FROM branches')) {
        if (!row.is_auto || !row.is_archived) {
            protectedIds.add(row.head_commit_id);
        }
    }
    // 保护每个聊天时间最新的 commit
    for (const row of db.all(
        `SELECT id FROM commits c
         WHERE created_at = (SELECT MAX(c2.created_at) FROM commits c2 WHERE c2.chat_name = c.chat_name)`,
    )) {
        protectedIds.add(row.id);
    }

    return protectedIds;
}

/**
 * 安全删除指定 commit 集合：删除前先修补存活子 commit 的 `parent_id` 与分支引用，确保 DAG 不断链。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {Set<string>} deleteIds
 * @returns {number}
 */
function removeCommitsSafely(db, deleteIds) {
    if (deleteIds.size === 0) {
        return 0;
    }
    const allCommits = db.all('SELECT id, parent_id FROM commits');
    const parentById = new Map();
    for (const c of allCommits) {
        parentById.set(c.id, c.parent_id);
    }

    /** 查找最近存活祖先 */
    const findSurvivingAncestor = (startId) => {
        const visited = new Set();
        let cur = startId;
        while (cur && deleteIds.has(cur)) {
            if (visited.has(cur)) return null;
            visited.add(cur);
            cur = parentById.get(cur) || null;
        }
        return cur || null;
    };

    // 修补所有存活子 commit 的 parent_id
    for (const c of allCommits) {
        if (deleteIds.has(c.id)) continue;
        if (c.parent_id && deleteIds.has(c.parent_id)) {
            const newParent = findSurvivingAncestor(c.parent_id);
            db.run('UPDATE commits SET parent_id = ? WHERE id = ?', newParent, c.id);
        }
    }

    // 修补或清理受影响分支（若某归档短分支的 head 也在 deleteIds 中，直接删掉该归档分支行）
    const branches = db.all('SELECT id, head_commit_id, root_commit_id, fork_from_commit_id FROM branches');
    for (const b of branches) {
        if (deleteIds.has(b.head_commit_id)) {
            db.run('DELETE FROM branches WHERE id = ?', b.id);
            continue;
        }
        let nextRoot = b.root_commit_id;
        let nextForkFrom = b.fork_from_commit_id;
        let changed = false;
        if (nextRoot && deleteIds.has(nextRoot)) {
            const survivingBranchCommits = db.all(
                'SELECT id FROM commits WHERE branch_id = ? ORDER BY created_at ASC, rowid ASC',
                b.id,
            ).filter((r) => !deleteIds.has(r.id));
            nextRoot = survivingBranchCommits[0]?.id || b.head_commit_id;
            changed = true;
        }
        if (nextForkFrom && deleteIds.has(nextForkFrom)) {
            nextForkFrom = findSurvivingAncestor(nextForkFrom);
            changed = true;
        }
        if (changed) {
            db.run(
                'UPDATE branches SET root_commit_id = ?, fork_from_commit_id = ? WHERE id = ?',
                nextRoot,
                nextForkFrom,
                b.id,
            );
        }
    }

    // 执行 commit 删除
    let removed = 0;
    for (const id of deleteIds) {
        const res = db.run('DELETE FROM commits WHERE id = ?', id);
        removed += Number(res?.changes || 0);
    }
    return removed;
}

/**
 * 标记-清除孤立 CAS blob，并严格执行「防断链铁律」：
 * 若任何存活子 blob 通过 `base_hash` 依赖待删 blob，先将子 blob 完整解压重压为无字典独立基线
 * (`base_hash = NULL, delta_depth = 0`)，再删除孤立旧 blob！
 * @param {import('./driver.js').TimelineDbHandle} db
 * @returns {{ removedBlobs: number, rebasedBlobs: number }}
 */
export function sweepUnreachableBlobs(db) {
    const rawCache = new Map();
    const reachableSet = new Set();

    const commits = db.all('SELECT meta_manifest_hash, floor_list_hash, sidecar_manifest_hash FROM commits');
    for (const commit of commits) {
        collectCommitBlobHashes(db, commit, reachableSet, rawCache);
    }

    const allBlobs = db.all('SELECT hash, codec, base_hash, delta_depth FROM blobs');
    const unreachableSet = new Set();
    const baseByHash = new Map();

    for (const b of allBlobs) {
        baseByHash.set(b.hash, b.base_hash);
        if (!reachableSet.has(b.hash)) {
            unreachableSet.add(b.hash);
        }
    }

    if (unreachableSet.size === 0) {
        return { removedBlobs: 0, rebasedBlobs: 0 };
    }

    // 检查所有存活 blob 的 base_hash 依赖链是否触及任何待删 blob
    const needsRebase = [];
    for (const b of allBlobs) {
        if (!reachableSet.has(b.hash)) continue;
        if (b.codec !== CODEC_ZSTD_DICT && !b.base_hash) continue;

        let cur = b.base_hash;
        const visited = new Set();
        let touchesDead = false;
        while (cur) {
            if (visited.has(cur)) break;
            visited.add(cur);
            if (unreachableSet.has(cur)) {
                touchesDead = true;
                break;
            }
            cur = baseByHash.get(cur) || null;
        }
        if (touchesDead) {
            needsRebase.push(b.hash);
        }
    }

    // 先将所有受影响存活子 blob 解压还原，并无字典重压为独立基线（delta_depth = 0）
    let rebasedBlobs = 0;
    for (const survivorHash of needsRebase) {
        const rawBuf = getBlobRaw(db, survivorHash, rawCache);
        const recompressed = compressBuffer(rawBuf, { preferDelta: false });
        db.run(
            `UPDATE blobs
             SET codec = ?, base_hash = NULL, delta_depth = 0, comp_size = ?, data = ?
             WHERE hash = ?`,
            recompressed.codec,
            recompressed.data.length,
            new Uint8Array(recompressed.data.buffer, recompressed.data.byteOffset, recompressed.data.byteLength),
            survivorHash,
        );
        rebasedBlobs += 1;
    }

    // 确认依赖全部解耦后，安全删除孤立 blob
    let removedBlobs = 0;
    for (const deadHash of unreachableSet) {
        const res = db.run('DELETE FROM blobs WHERE hash = ?', deadHash);
        removedBlobs += Number(res?.changes || 0);
    }

    return { removedBlobs, rebasedBlobs };
}

/**
 * 执行分级保留与容量水位 GC：
 * 1. 温区折叠非置顶的 `is_state_only` / `is_autosave` / `is_auto_swipe` 中间修订；
 * 2. 冷区按策略（或 aggressive）清理超龄未命名短命自动分支（推进 < 2 楼）；
 * 3. 若磁盘体积超出上限水位（90%，aggressive 下 75%），按最旧非保护提交逐步裁剪；
 * 4. 执行防断链 Mark-and-Sweep 清理孤立 blob 并调用 `PRAGMA incremental_vacuum`。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {{ policy: object, aggressive?: boolean, maxBytes?: number, now?: number }} options
 * @returns {{ removedCommits: number, removedBlobs: number, rebasedBlobs: number, freedBytes: number, beforeBytes: number, afterBytes: number }}
 */
export function runTimelineGc(db, options) {
    const now = Number(options.now || Date.now());
    const policy = options.policy || {};
    const aggressive = Boolean(options.aggressive);
    const maxBytes = Number(options.maxBytes || policy.maxPerCardBytes || 200 * 1024 * 1024);
    const hotCutoff = now - HOT_WINDOW_MS;
    const coldCutoff = now - Math.max(1, Number(policy.coldDays || 30)) * DAY_MS;

    const beforeBytes = getDbDiskBytes(db.dbPath);

    // 判定阶段 3 容量水位前先尝试回缩 -wal，避免高水位 WAL 虚增磁盘体积误删历史
    try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
        // 忽略并发锁导致的预检 checkpoint 延迟
    }
    const effectiveBeforeBytes = getDbDiskBytes(db.dbPath);

    let removedCommits = 0;
    let removedBlobs = 0;
    let rebasedBlobs = 0;

    db.transaction(() => {
        const protectedIds = buildProtectedCommitSet(db);
        const deleteIds = new Set();

        // 计算每个聊天的热区提交集合（最近 24h 或最近 100 次）
        const hotIds = new Set();
        const chatNames = db.all('SELECT DISTINCT chat_name FROM commits').map((r) => r.chat_name);
        for (const chatName of chatNames) {
            const rows = db.all(
                'SELECT id, created_at FROM commits WHERE chat_name = ? ORDER BY created_at DESC, rowid DESC',
                chatName,
            );
            for (let i = 0; i < rows.length; i++) {
                if (i < HOT_MIN_COMMITS_PER_CHAT || rows[i].created_at >= hotCutoff) {
                    hotIds.add(rows[i].id);
                }
            }
        }

        // 阶段 1：温区折叠连续状态修订 / 自动草稿 / auto-swipe 中间态
        const foldable = db.all(
            `SELECT id, created_at FROM commits
             WHERE (is_state_only = 1 OR is_autosave = 1 OR is_auto_swipe = 1)
             ORDER BY created_at ASC, rowid ASC`,
        );
        for (const row of foldable) {
            if (protectedIds.has(row.id)) continue;
            if (!aggressive && hotIds.has(row.id)) continue;
            deleteIds.add(row.id);
        }

        // 阶段 2：冷区清理超龄未命名短命自动分支（推进 < 2 楼）
        if (aggressive || policy.autoPruneColdShortBranches) {
            const autoBranches = db.all(
                'SELECT id, head_commit_id, fork_floor, updated_at FROM branches WHERE is_auto = 1',
            );
            for (const b of autoBranches) {
                if (!aggressive && b.updated_at >= coldCutoff) continue;
                const head = db.get('SELECT id, floor_count, pinned FROM commits WHERE id = ?', b.head_commit_id);
                if (!head || head.pinned) continue;
                const advancedFloors = b.fork_floor != null ? (head.floor_count - b.fork_floor) : head.floor_count;
                if (advancedFloors >= 2) continue;

                // 收集仅属于该分支的非保护提交
                const branchCommits = db.all('SELECT id FROM commits WHERE branch_id = ?', b.id);
                let hasPinned = false;
                for (const bc of branchCommits) {
                    if (protectedIds.has(bc.id) && bc.id !== b.head_commit_id) {
                        hasPinned = true;
                        break;
                    }
                }
                if (hasPinned) continue;
                // 若 head 本身被 checkpoint/pinned 保护也跳过
                const headPinned = db.get(
                    'SELECT 1 AS hit FROM checkpoints WHERE commit_id = ? LIMIT 1',
                    b.head_commit_id,
                );
                if (headPinned) continue;

                for (const bc of branchCommits) {
                    deleteIds.add(bc.id);
                }
                deleteIds.add(b.head_commit_id);
            }
        }

        // 阶段 3：容量水位裁剪（按预检 checkpoint 后的真实磁盘体积判定，优先豁免 24h 热区 hotIds）
        const watermark = aggressive ? Math.floor(maxBytes * 0.75) : Math.floor(maxBytes * 0.9);
        if (effectiveBeforeBytes > watermark) {
            const candidates = db.all('SELECT id FROM commits ORDER BY created_at ASC, rowid ASC');
            // 每次水位触发最多清理一半非保护历史，留出缓冲并防止一次删光
            const maxToTrim = Math.max(1, Math.ceil(candidates.length * (aggressive ? 0.6 : 0.35)));
            let trimmed = 0;
            for (const c of candidates) {
                if (trimmed >= maxToTrim) break;
                if (protectedIds.has(c.id) || hotIds.has(c.id) || deleteIds.has(c.id)) continue;
                deleteIds.add(c.id);
                trimmed += 1;
            }
            if (aggressive && trimmed < maxToTrim) {
                for (const c of candidates) {
                    if (trimmed >= maxToTrim) break;
                    if (protectedIds.has(c.id) || deleteIds.has(c.id)) continue;
                    deleteIds.add(c.id);
                    trimmed += 1;
                }
            }
        }

        removedCommits = removeCommitsSafely(db, deleteIds);
        const sweep = sweepUnreachableBlobs(db);
        removedBlobs = sweep.removedBlobs;
        rebasedBlobs = sweep.rebasedBlobs;
    });

    // 事务外执行增量空页回收与 WAL TRUNCATE checkpoint（若 -wal 仍非空亦尝试回缩）
    let remainingWalBytes = 0;
    try {
        const walStat = fs.statSync(`${db.dbPath}-wal`);
        if (walStat.isFile()) {
            remainingWalBytes = walStat.size;
        }
    } catch {
        remainingWalBytes = 0;
    }

    if (removedBlobs > 0 || removedCommits > 0 || aggressive) {
        try {
            runIncrementalVacuum(db, aggressive ? 2048 : 512);
            db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
            // 忽略并发锁导致的 vacuum 延迟
        }
    } else if (remainingWalBytes > 0) {
        try {
            db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
            // 忽略并发锁导致的 checkpoint 延迟
        }
    }

    const afterBytes = getDbDiskBytes(db.dbPath);
    return {
        removedCommits,
        removedBlobs,
        rebasedBlobs,
        freedBytes: Math.max(0, beforeBytes - afterBytes),
        beforeBytes,
        afterBytes,
    };
}
