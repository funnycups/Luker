import { getBlobJson, reconstructFloor } from './cas.js';
import { sha256Hex } from './codec.js';
import {
    SYSTEM_PLACEHOLDER_LABELS,
    cleanStoryExcerpt,
    cleanStoryExcerptStrict,
    cleanStoryText,
    collectPeerVersionCommits,
    compactBranchLabel,
    findExactCommitForFloor,
    getFloorContentFingerprint,
    hasMatchingPrefix,
} from './mindmap.js';

/** 千楼性能硬上限：单条剧情线最多返回 240 个刻度节点 */
const MAX_TIMEMACHINE_TICKS = 240;
/** 索引构建期按需解压空 preview 关键节点的上限 */
const MAX_LAZY_KEY_DECOMPRESS = 24;
/** 单次窗口查询消息上限 */
const MAX_WINDOW_LIMIT = 30;
/** 平行版本列表最大条数 */
const MAX_VERSIONS = 16;

/**
 * 构造空的 Time Machine 索引结果。
 * @returns {{ defaultTrackId: null, tracks: any[], stats: object }}
 */
export function createEmptyTimeMachineIndex() {
    return {
        defaultTrackId: null,
        tracks: [],
        stats: {
            trackCount: 0,
            maxFloors: 0,
            checkpointCount: 0,
            forkCount: 0,
            deletedCount: 0,
            totalCommits: 0,
        },
    };
}

/**
 * 计算一条楼层指纹序列的 1-based 滚动前缀哈希数组（`prefixHashes[f]` 为前 `f` 楼指纹链哈希），
 * 用于将跨千楼历史 commit 精确匹配从 O(N^2) 降至 O(1) 查表。
 * @param {string[]} fps
 * @returns {string[]}
 */
function computeRollingPrefixHashes(fps) {
    const out = new Array(fps.length + 1);
    out[0] = '__ROOT__';
    let acc = '';
    for (let i = 0; i < fps.length; i++) {
        // 每层做轻量递推哈希，避免拼接超长字符串导致 O(N^2) 内存拷贝
        acc = sha256Hex(`${acc}|${fps[i]}`).slice(0, 24);
        out[i + 1] = acc;
    }
    return out;
}

/**
 * 判定 Time Machine 剧情线类型。
 * @param {object} ep
 * @returns {'current' | 'main' | 'manual' | 'regen' | 'checkpoint' | 'deleted'}
 */
function classifyTrackKind(ep) {
    if (ep.isCurrent) return 'current';
    if (ep.branch?.branch_kind === 'regen') return 'regen';
    if (
        ep.commit.op_kind === 'delete'
        || ep.commit.op_reason === 'delete'
        || ep.branch?.branch_kind === 'truncate_archive'
        || ep.commit.op_kind === 'truncate'
        || ep.commit.op_kind === 'pre_restore'
        || ep.commit.op_reason === 'truncate'
        || ep.commit.op_reason === 'pre_truncate'
        || ep.commit.op_reason === 'pre_restore'
    ) {
        return 'deleted';
    }
    if (ep.branch?.branch_kind === 'manual' || ep.branch?.branch_kind === 'auto_swipe_fork') {
        return 'manual';
    }
    if (ep.hasExplicitCheckpoint) {
        return 'checkpoint';
    }
    return 'main';
}

/**
 * 剧情线排序权重：current > main > manual > checkpoint > regen > deleted。
 * @param {string} kind
 * @returns {number}
 */
function trackKindRank(kind) {
    switch (kind) {
        case 'current':
            return 100;
        case 'main':
            return 85;
        case 'manual':
            return 75;
        case 'checkpoint':
            return 65;
        case 'regen':
            return 50;
        case 'deleted':
            return 20;
        default:
            return 10;
    }
}

/**
 * 构建仿 macOS Time Machine 的全家族剧情线与时间刻度索引（纯只读同步）。
 * 除 `lastExcerpt` 与最多 24 个无缓存预览的关键刻度外，全程零正文解压，千楼依然毫秒级完成。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @returns {{ defaultTrackId: string | null, tracks: object[], stats: object }}
 */
export function buildTimeMachineIndex(db) {
    const totalCommitRow = db.get('SELECT COUNT(*) AS cnt FROM commits');
    const totalCommits = Number(totalCommitRow?.cnt || 0);
    if (totalCommits === 0) {
        return createEmptyTimeMachineIndex();
    }

    const rawCache = new Map();
    const allBranches = db.all('SELECT * FROM branches ORDER BY updated_at DESC, rowid DESC');
    const allCheckpoints = db.all('SELECT * FROM checkpoints ORDER BY created_at DESC, rowid DESC');
    const allCommitRows = db.all(
        `SELECT id, chat_name, branch_id, parent_id, floor_list_hash, sidecar_manifest_hash,
                floor_count, op_kind, op_reason, pinned, label, created_at
         FROM commits
         ORDER BY created_at DESC, rowid DESC`,
    );

    const commitById = new Map(allCommitRows.map((r) => [r.id, r]));
    const branchById = new Map(allBranches.map((b) => [b.id, b]));
    const branchByHeadCommit = new Map();
    for (const b of allBranches) {
        if (!branchByHeadCommit.has(b.head_commit_id)) {
            branchByHeadCommit.set(b.head_commit_id, b);
        }
    }

    /** @type {Map<string, any[]>} */
    const checkpointsByCommit = new Map();
    for (const cp of allCheckpoints) {
        const list = checkpointsByCommit.get(cp.commit_id) || [];
        list.push(cp);
        checkpointsByCommit.set(cp.commit_id, list);
    }

    // 缓存每个 floor_list_hash 的 records、指纹数组及滚动前缀哈希
    /** @type {Map<string, { records: object[], fps: string[], prefixHashes: string[] }>} */
    const floorListMetaCache = new Map();
    const loadFloorMeta = (floorListHash) => {
        if (!floorListHash) {
            return { records: [], fps: [], prefixHashes: ['__ROOT__'] };
        }
        const cached = floorListMetaCache.get(floorListHash);
        if (cached) return cached;
        let records = [];
        try {
            const parsed = getBlobJson(db, floorListHash, rawCache);
            if (Array.isArray(parsed)) {
                records = parsed;
            }
        } catch {
            records = [];
        }
        const fps = records.map(getFloorContentFingerprint);
        const prefixHashes = computeRollingPrefixHashes(fps);
        const meta = { records, fps, prefixHashes };
        floorListMetaCache.set(floorListHash, meta);
        return meta;
    };

    // 缓存每个 sidecar_manifest_hash 的命名空间数量（绝不解压大 sidecar 值）
    /** @type {Map<string, number>} */
    const sidecarCountCache = new Map();
    const getSidecarCount = (sidecarManifestHash) => {
        if (!sidecarManifestHash) return 0;
        if (sidecarCountCache.has(sidecarManifestHash)) {
            return sidecarCountCache.get(sidecarManifestHash);
        }
        let count = 0;
        try {
            const manifest = getBlobJson(db, sidecarManifestHash, rawCache);
            if (manifest?.entries && typeof manifest.entries === 'object') {
                count = Object.keys(manifest.entries).length;
            }
        } catch {
            count = 0;
        }
        sidecarCountCache.set(sidecarManifestHash, count);
        return count;
    };

    // 按 floor_count 分桶建立历史 commit 索引，便于后续 O(1) 精确楼层匹配
    /** @type {Map<number, any[]>} */
    const commitsByFloorCount = new Map();
    for (const c of allCommitRows) {
        if (!c.floor_count || c.floor_count <= 0) continue;
        let bucket = commitsByFloorCount.get(c.floor_count);
        if (!bucket) {
            bucket = [];
            commitsByFloorCount.set(c.floor_count, bucket);
        }
        bucket.push(c);
    }

    // 按 `(floor, prefixHash)` 索引检查点，让共享该前缀的任意轨道都能准确显示 ⭐ 存档点
    /** @type {Map<string, any>} */
    const checkpointByFloorPrefix = new Map();
    for (const cp of allCheckpoints) {
        const c = commitById.get(cp.commit_id);
        if (!c) continue;
        const meta = loadFloorMeta(c.floor_list_hash);
        if (meta.records.length === 0) continue;
        const cpFloor = Number.isInteger(cp.floor_index)
            ? Math.min(meta.records.length, Math.max(1, cp.floor_index + 1))
            : meta.records.length;
        const key = `${cpFloor}\0${meta.prefixHashes[cpFloor]}`;
        if (!checkpointByFloorPrefix.has(key)) {
            checkpointByFloorPrefix.set(key, cp);
        }
    }

    // 判定最新活跃主线 HEAD（排除已删聊天、已归档分支、重抽/截断历史分支）
    const isDeletedCommit = (commitId) => {
        const row = commitById.get(commitId);
        return Boolean(row && (row.op_kind === 'delete' || row.op_reason === 'delete'));
    };
    const activeMainBranch = allBranches.find(
        (b) => !b.is_archived
            && b.branch_kind !== 'regen'
            && b.branch_kind !== 'truncate_archive'
            && b.branch_kind !== 'checkpoint'
            && b.branch_kind !== 'auto_swipe_fork'
            && !isDeletedCommit(b.head_commit_id),
    ) || allBranches.find(
        (b) => !b.is_archived && !isDeletedCommit(b.head_commit_id),
    ) || allBranches.find((b) => !isDeletedCommit(b.head_commit_id)) || null;
    const currentHeadCommitId = activeMainBranch?.head_commit_id || null;

    // ===== 1. 采集并去重剧情线终点（Tracks） =====
    /** @type {Map<string, any>} */
    const candidateEndpointCommits = new Map();
    const pushCandidate = (row) => {
        if (row && row.id && !candidateEndpointCommits.has(row.id)) {
            candidateEndpointCommits.set(row.id, row);
        }
    };

    for (const b of allBranches) {
        pushCandidate(commitById.get(b.head_commit_id));
    }
    for (const cp of allCheckpoints) {
        pushCandidate(commitById.get(cp.commit_id));
    }
    for (const c of allCommitRows) {
        if (c.op_kind === 'regen_remove') continue;
        if (
            c.pinned
            || c.op_kind === 'delete'
            || c.op_kind === 'truncate'
            || c.op_kind === 'delete_floor'
            || c.op_kind === 'pre_restore'
            || c.op_kind === 'checkpoint'
            || c.op_reason === 'delete'
            || c.op_reason === 'truncate'
            || c.op_reason === 'pre_truncate'
            || c.op_reason === 'pre_restore'
        ) {
            pushCandidate(c);
        }
    }

    const rawTrackEps = [];
    for (const commit of candidateEndpointCommits.values()) {
        const meta = loadFloorMeta(commit.floor_list_hash);
        if (meta.records.length === 0) continue;
        const cps = checkpointsByCommit.get(commit.id) || [];
        const branch = branchByHeadCommit.get(commit.id) || branchById.get(commit.branch_id) || null;
        const isCurrent = commit.id === currentHeadCommitId;
        const isBranchHead = branchByHeadCommit.has(commit.id);
        const hasExplicitCheckpoint = cps.length > 0 || commit.op_kind === 'checkpoint' || commit.op_reason === 'checkpoint';
        const isUserCustomLabel = Boolean(commit.label && !SYSTEM_PLACEHOLDER_LABELS.has(commit.label));

        const ep = {
            commit,
            branch,
            checkpoints: cps,
            records: meta.records,
            fps: meta.fps,
            prefixHashes: meta.prefixHashes,
            isCurrent,
            isBranchHead,
            hasExplicitCheckpoint,
            isUserCustomLabel,
            updatedAt: Math.max(Number(commit.created_at || 0), Number(branch?.updated_at || 0)),
            createdAt: Number(branch?.created_at || commit.created_at || 0),
        };
        ep.kind = classifyTrackKind(ep);
        ep.isDeleted = ep.kind === 'deleted';
        rawTrackEps.push(ep);
    }

    if (rawTrackEps.length === 0) {
        return createEmptyTimeMachineIndex();
    }

    // 高优先级与更长路径排前，便于相同前缀去重
    rawTrackEps.sort((a, b) => {
        const ra = trackKindRank(a.kind);
        const rb = trackKindRank(b.kind);
        if (ra !== rb) return rb - ra;
        if (a.records.length !== b.records.length) return b.records.length - a.records.length;
        return b.updatedAt - a.updatedAt;
    });

    /** @type {Map<string, any>} fullPrefixHash -> ep */
    const dedupedEps = [];
    const seenFullHash = new Map();
    const activeBranchEps = rawTrackEps.filter((ep) => !ep.isDeleted && (ep.isCurrent || ep.isBranchHead));

    for (const ep of rawTrackEps) {
        const fullKey = `${ep.records.length}:${ep.prefixHashes[ep.records.length]}`;
        if (seenFullHash.has(fullKey)) {
            continue;
        }

        // 若是 checkpoint 轨道且已被另一条更长（且未删除）的轨道作为完全相同的前缀包含，
        // 它已作为 ⭐ 关键刻度高亮在那条更长轨道的刻度尺上，不再单独列为重复轨道
        if (
            ep.kind === 'checkpoint'
            && activeBranchEps.some(
                (act) => act !== ep
                    && !act.isDeleted
                    && (act.records.length > ep.records.length
                        || (act.records.length === ep.records.length && act.kind !== 'checkpoint'))
                    && act.prefixHashes[ep.records.length] === ep.prefixHashes[ep.records.length],
            )
        ) {
            continue;
        }

        // 若是普通中间 checkpoint / pinned / pre_restore 点（非独立分支 HEAD）且已被更长活跃分支完整覆盖，
        // 它会作为 ⭐ 刻度出现在对应活跃轨道的时间尺上，无需单独拉出一条重复短线
        if (
            !ep.isCurrent
            && !ep.isBranchHead
            && activeBranchEps.some(
                (act) => act.records.length >= ep.records.length
                    && act.prefixHashes[ep.records.length] === ep.prefixHashes[ep.records.length],
            )
        ) {
            continue;
        }

        // 已删/截断归档分支若已被更长或等长活跃线完整覆盖（无独有已删楼层），也无需重复出线
        if (
            ep.isDeleted
            && !ep.hasExplicitCheckpoint
            && !ep.isUserCustomLabel
            && activeBranchEps.some(
                (act) => act.records.length >= ep.records.length
                    && act.prefixHashes[ep.records.length] === ep.prefixHashes[ep.records.length],
            )
        ) {
            continue;
        }

        seenFullHash.set(fullKey, ep);
        dedupedEps.push(ep);
    }

    // 最终稳定排序：current 排最前，其次 main / manual / checkpoint / regen，deleted 排最后
    dedupedEps.sort((a, b) => {
        const ra = trackKindRank(a.kind);
        const rb = trackKindRank(b.kind);
        if (ra !== rb) return rb - ra;
        return b.updatedAt - a.updatedAt;
    });

    // ===== 2. 跨轨道统计每楼位分叉数（forkCount） =====
    /** @type {Map<string, Set<string>>} `${floor}\0${prefixHashBefore}` -> Set<fpAtFloor> */
    const forkBuckets = new Map();
    for (const ep of dedupedEps) {
        for (let f = 1; f <= ep.records.length; f++) {
            const key = `${f}\0${ep.prefixHashes[f - 1]}`;
            let set = forkBuckets.get(key);
            if (!set) {
                set = new Set();
                forkBuckets.set(key, set);
            }
            set.add(ep.fps[f - 1]);
        }
    }

    let totalForkPoints = 0;
    for (const set of forkBuckets.values()) {
        if (set.size >= 2) {
            totalForkPoints += 1;
        }
    }

    // ===== 3. 为每条 Track 生成精确刻度节点（Snapshots，<= 240 硬上限） =====
    const primaryTrackEp = dedupedEps[0];
    let maxFloors = 0;
    let lazyDecompressBudget = MAX_LAZY_KEY_DECOMPRESS;

    const extractLazyExcerpt = (rec, maxLen) => {
        if (!rec) return '';
        // 严格清洗 rec.preview（若被 120 字截断在 <think_nya>... 内部则返回 ''，强制解压单楼拿真正正文）
        if (rec.preview) {
            const cleaned = cleanStoryExcerptStrict(rec.preview, maxLen);
            if (cleaned) return cleaned;
        }
        try {
            const msg = reconstructFloor(db, rec, rawCache);
            return cleanStoryExcerpt(msg?.mes || rec.preview || '', maxLen);
        } catch {
            return '';
        }
    };

    const tracks = dedupedEps.map((ep, trackIdx) => {
        const totalFloors = ep.records.length;
        if (totalFloors > maxFloors) {
            maxFloors = totalFloors;
        }

        // 计算与主线（第一条 track）的首个内容分歧 1-based 楼层
        let forkFloor = null;
        if (trackIdx > 0 && primaryTrackEp) {
            const minLen = Math.min(totalFloors, primaryTrackEp.records.length);
            for (let i = 0; i < minLen; i++) {
                if (ep.fps[i] !== primaryTrackEp.fps[i]) {
                    forkFloor = i + 1;
                    break;
                }
            }
        }

        const branchId = ep.branch?.id || ep.commit.branch_id || null;
        const chatName = ep.commit.chat_name || ep.branch?.chat_name || '';

        // 构造每条轨道的简洁人类可读标签
        let trackLabel = compactBranchLabel(ep.branch?.name || chatName || '主线');
        if (ep.kind === 'current') {
            trackLabel = ep.branch?.branch_kind === 'manual' ? compactBranchLabel(ep.branch.name) : '主线';
        } else if (ep.kind === 'regen') {
            trackLabel = ep.branch?.name || '重抽';
        } else if (ep.kind === 'deleted') {
            trackLabel = ep.commit.op_kind === 'delete'
                ? `已删 · ${compactBranchLabel(chatName)}`
                : compactBranchLabel(ep.branch?.name || '截断保护');
        } else if (ep.kind === 'checkpoint' && ep.checkpoints[0]?.name) {
            trackLabel = ep.checkpoints[0].name;
        }

        // 为 1..totalFloors 零解压匹配精确历史 commit 并计算刻度属性
        const rawTicks = new Array(totalFloors);
        let keyCount = 0;

        for (let f = 1; f <= totalFloors; f++) {
            const targetPrefixHash = ep.prefixHashes[f];
            let matchedCommit = null;
            let isExactCommit = false;

            if (f === totalFloors) {
                matchedCommit = ep.commit;
                isExactCommit = true;
            } else {
                const bucket = commitsByFloorCount.get(f);
                if (bucket && bucket.length > 0) {
                    // 优先同 branchId，其次同 chatName，其次任意同家族精确前缀匹配（桶内已按时间倒序）
                    let bestSameChat = null;
                    let bestAny = null;
                    for (const cand of bucket) {
                        const candMeta = loadFloorMeta(cand.floor_list_hash);
                        if (candMeta.prefixHashes[f] !== targetPrefixHash) continue;
                        if (branchId && cand.branch_id === branchId) {
                            matchedCommit = cand;
                            break;
                        }
                        if (!bestSameChat && cand.chat_name === chatName) {
                            bestSameChat = cand;
                        }
                        if (!bestAny) {
                            bestAny = cand;
                        }
                    }
                    matchedCommit = matchedCommit || bestSameChat || bestAny;
                    if (matchedCommit) {
                        isExactCommit = true;
                    }
                }
            }

            const effectiveCommit = matchedCommit || ep.commit;
            const rec = ep.records[f - 1];
            const cpRow = checkpointByFloorPrefix.get(`${f}\0${targetPrefixHash}`) || null;
            const checkpointName = cpRow?.name || null;
            const forkCount = forkBuckets.get(`${f}\0${ep.prefixHashes[f - 1]}`)?.size || 1;
            const hasCustomLabel = Boolean(
                isExactCommit
                && effectiveCommit.pinned
                && effectiveCommit.label
                && !SYSTEM_PLACEHOLDER_LABELS.has(effectiveCommit.label),
            );

            let tickKind = 'floor';
            let isKey = false;
            if (f === totalFloors && ep.isDeleted) {
                tickKind = 'deleted';
                isKey = true;
            } else if (f === totalFloors) {
                tickKind = 'head';
                isKey = true;
            } else if (checkpointName) {
                tickKind = 'checkpoint';
                isKey = true;
            } else if (forkCount >= 2 || (forkFloor !== null && f === forkFloor)) {
                tickKind = 'fork';
                isKey = true;
            } else if (isExactCommit && effectiveCommit.op_kind === 'regen_reply') {
                tickKind = 'regen';
                isKey = true;
            } else if (hasCustomLabel) {
                tickKind = 'milestone';
                isKey = true;
            } else if (f === 1) {
                tickKind = 'start';
                isKey = true;
            }

            if (isKey) {
                keyCount += 1;
            }

            const swipeCount = Number(rec?.swipeCount || 0);
            // 普通刻度严格清洗 rec.preview，若剥离脏思考块后为空则绝不泄露思考链片段；
            // 仅 isKey 节点在预算内按需解压单楼取真正干净的正文摘录，普通非关键节点返回 ''
            let excerpt = rec?.preview ? cleanStoryExcerptStrict(rec.preview, 72) : '';
            if (!excerpt && isKey && lazyDecompressBudget > 0) {
                lazyDecompressBudget -= 1;
                excerpt = extractLazyExcerpt(rec, 72);
            }

            rawTicks[f - 1] = {
                floor: f,
                commitId: effectiveCommit.id,
                isExactCommit,
                createdAt: Number(effectiveCommit.created_at || ep.updatedAt || 0),
                opKind: effectiveCommit.op_kind || 'save',
                opReason: effectiveCommit.op_reason || null,
                kind: tickKind,
                isKey,
                pinned: Boolean(cpRow || (isExactCommit && effectiveCommit.pinned)),
                checkpointName,
                label: isExactCommit ? (effectiveCommit.label || null) : null,
                hasSwipes: swipeCount > 1,
                swipeCount,
                forkCount,
                sidecarCount: getSidecarCount(effectiveCommit.sidecar_manifest_hash),
                excerpt,
            };
        }

        // 若楼层 >= 16 且关键刻度稀少，按适当步长自动补充 milestone 分段刻度
        if (totalFloors >= 16) {
            const step = totalFloors <= 60 ? 10 : (totalFloors <= 180 ? 20 : 25);
            const desiredMinKeys = Math.min(10, Math.floor(totalFloors / step) + 2);
            if (keyCount < desiredMinKeys) {
                for (let f = step; f < totalFloors; f += step) {
                    const tick = rawTicks[f - 1];
                    if (tick && !tick.isKey) {
                        tick.kind = 'milestone';
                        tick.isKey = true;
                        keyCount += 1;
                        if (!tick.excerpt && lazyDecompressBudget > 0) {
                            lazyDecompressBudget -= 1;
                            tick.excerpt = extractLazyExcerpt(ep.records[f - 1], 72);
                        }
                    }
                }
            }
        }

        // 千楼性能硬上限：<= 240 全量返回，> 240 保留全部关键刻度 + 均匀采样至 <= 240
        let snapshots;
        if (totalFloors <= MAX_TIMEMACHINE_TICKS) {
            snapshots = rawTicks;
        } else {
            const keyTicks = rawTicks.filter((t) => t.isKey);
            const nonKeyTicks = rawTicks.filter((t) => !t.isKey);
            const selected = new Map();

            if (keyTicks.length <= MAX_TIMEMACHINE_TICKS) {
                for (const t of keyTicks) {
                    selected.set(t.floor, t);
                }
                const remainingBudget = MAX_TIMEMACHINE_TICKS - selected.size;
                if (remainingBudget > 0 && nonKeyTicks.length > 0) {
                    // 优先在有精确历史 commit 的楼层中均匀采样
                    const exactPool = nonKeyTicks.filter((t) => t.isExactCommit);
                    const pool = exactPool.length >= remainingBudget ? exactPool : nonKeyTicks;
                    const stride = pool.length / remainingBudget;
                    for (let i = 0; i < remainingBudget; i++) {
                        const pick = pool[Math.min(pool.length - 1, Math.floor(i * stride))];
                        if (pick) {
                            selected.set(pick.floor, pick);
                        }
                    }
                }
            } else {
                // 极端情况：关键节点本身超 240，分级保底：首尾(1 / totalFloors) -> checkpoint -> fork/regen/deleted -> milestone
                const pickUniformly = (pool, budget) => {
                    if (budget <= 0 || pool.length === 0) return;
                    const maxAllowed = Math.min(MAX_TIMEMACHINE_TICKS, selected.size + budget);
                    if (pool.length <= budget) {
                        for (const item of pool) {
                            if (selected.size >= maxAllowed) break;
                            selected.set(item.floor, item);
                        }
                        return;
                    }
                    const stride = (pool.length - 1) / Math.max(1, budget - 1);
                    for (let i = 0; i < budget && selected.size < maxAllowed; i++) {
                        const idx = budget === 1 ? 0 : Math.min(pool.length - 1, Math.round(i * stride));
                        const pick = pool[idx];
                        if (pick && !selected.has(pick.floor)) {
                            selected.set(pick.floor, pick);
                        }
                    }
                    if (selected.size < maxAllowed) {
                        for (const item of pool) {
                            if (selected.size >= maxAllowed) break;
                            if (!selected.has(item.floor)) {
                                selected.set(item.floor, item);
                            }
                        }
                    }
                };

                // 1) 首尾必保（floor === 1 与 floor === totalFloors）
                const firstTick = rawTicks[0];
                const lastTick = rawTicks[rawTicks.length - 1];
                if (firstTick) selected.set(firstTick.floor, firstTick);
                if (lastTick) selected.set(lastTick.floor, lastTick);

                // 2) checkpoint 优先保留（若 checkpoint 自身仍超过剩余名额则均匀抽样）
                const checkpointPool = keyTicks.filter(
                    (t) => !selected.has(t.floor) && (Boolean(t.checkpointName) || t.kind === 'checkpoint' || t.pinned),
                );
                pickUniformly(checkpointPool, MAX_TIMEMACHINE_TICKS - selected.size);

                // 3) 剩余名额优先对 fork/regen/deleted 均匀抽样
                const importantPool = keyTicks.filter(
                    (t) => !selected.has(t.floor) && t.kind !== 'milestone',
                );
                pickUniformly(importantPool, MAX_TIMEMACHINE_TICKS - selected.size);

                // 4) 若仍有空余，再对 milestone 均匀抽样
                const milestonePool = keyTicks.filter(
                    (t) => !selected.has(t.floor) && t.kind === 'milestone',
                );
                pickUniformly(milestonePool, MAX_TIMEMACHINE_TICKS - selected.size);
            }

            snapshots = Array.from(selected.values()).sort((a, b) => a.floor - b.floor);
        }

        const lastRec = ep.records[totalFloors - 1];
        const lastExcerpt = extractLazyExcerpt(lastRec, 80);

        return {
            trackId: `head:${ep.commit.id}`,
            headCommitId: ep.commit.id,
            branchId,
            chatName,
            label: trackLabel,
            kind: ep.kind,
            isCurrent: ep.isCurrent,
            isDeleted: ep.isDeleted,
            totalFloors,
            forkFloor,
            createdAt: ep.createdAt,
            updatedAt: ep.updatedAt,
            lastExcerpt,
            snapshots,
        };
    });

    const defaultTrack = tracks.find((t) => t.isCurrent) || tracks[0] || null;
    const deletedCount = tracks.filter((t) => t.isDeleted).length;

    return {
        defaultTrackId: defaultTrack ? defaultTrack.trackId : null,
        tracks,
        stats: {
            trackCount: tracks.length,
            maxFloors,
            checkpointCount: allCheckpoints.length,
            forkCount: totalForkPoints,
            deletedCount,
            totalCommits,
        },
    };
}

/**
 * 解析 Time Machine 前景聊天快照窗口（纯只读同步）：
 * 仅解压 `pageStart..pageEnd`（最多 30 楼）消息正文，并附带 `exactCommit` 的 `sidecarCount`/`metaKeyCount`
 *（只读 manifest 键数，绝不解压 `LWB_SNAP` 大值）与同前缀平行宇宙版本列表。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {{ headCommitId: string, targetFloor?: number, endFloor?: number, limit?: number, includeVersions?: boolean }} options
 * @returns {{ snapshot: object, page: object, messages: object[], versions: object[] }}
 */
export function resolveSnapshotWindowFromDb(db, options) {
    const headCommitId = String(options?.headCommitId || '').trim();
    if (!headCommitId) {
        const err = new Error('timeline: 缺少 headCommitId');
        err.code = 'INVALID_ARGUMENT';
        err.status = 400;
        throw err;
    }

    const headCommit = db.get('SELECT * FROM commits WHERE id = ?', headCommitId);
    if (!headCommit) {
        const err = new Error(`timeline: 找不到指定的历史提交 (${headCommitId})`);
        err.code = 'TIMELINE_NOT_FOUND';
        err.status = 404;
        throw err;
    }

    const rawCache = new Map();
    const headRecords = getBlobJson(db, headCommit.floor_list_hash, rawCache);
    const totalFloors = Array.isArray(headRecords) ? headRecords.length : 0;

    const headBranch = headCommit.branch_id
        ? db.get('SELECT * FROM branches WHERE id = ?', headCommit.branch_id)
        : null;

    const readManifestStats = (commitRow) => {
        let sidecarNames = [];
        let sidecarCount = 0;
        if (commitRow?.sidecar_manifest_hash) {
            try {
                const scManifest = getBlobJson(db, commitRow.sidecar_manifest_hash, rawCache);
                const keys = scManifest?.entries && typeof scManifest.entries === 'object'
                    ? Object.keys(scManifest.entries).sort()
                    : [];
                sidecarCount = keys.length;
                sidecarNames = keys.slice(0, 12);
            } catch {
                sidecarCount = 0;
                sidecarNames = [];
            }
        }
        let metaKeyCount = 0;
        if (commitRow?.meta_manifest_hash) {
            try {
                const metaManifest = getBlobJson(db, commitRow.meta_manifest_hash, rawCache);
                if (metaManifest?.metaEntries && typeof metaManifest.metaEntries === 'object') {
                    metaKeyCount = Object.keys(metaManifest.metaEntries).length;
                }
            } catch {
                metaKeyCount = 0;
            }
        }
        return { sidecarCount, sidecarNames, metaKeyCount };
    };

    if (totalFloors === 0) {
        const manifestStats = readManifestStats(headCommit);
        return {
            snapshot: {
                headCommitId,
                exactCommitId: headCommit.id,
                isExactCommit: true,
                targetFloor: 0,
                totalFloors: 0,
                chatName: headCommit.chat_name || '',
                branchId: headCommit.branch_id || null,
                branchName: headBranch?.name || headCommit.chat_name || '主线',
                commitCreatedAt: headCommit.created_at,
                opKind: headCommit.op_kind,
                opReason: headCommit.op_reason || null,
                pinned: Boolean(headCommit.pinned),
                checkpointName: null,
                label: headCommit.label || null,
                ...manifestStats,
            },
            page: {
                startFloor: 0,
                endFloor: 0,
                hasMoreBefore: false,
                remainingBefore: 0,
            },
            messages: [],
            versions: [],
        };
    }

    const rawTarget = options.targetFloor === undefined || options.targetFloor === null
        ? totalFloors
        : Math.floor(Number(options.targetFloor));
    const targetFloor = Number.isFinite(rawTarget)
        ? Math.max(1, Math.min(totalFloors, rawTarget))
        : totalFloors;

    const rawEnd = options.endFloor === undefined || options.endFloor === null
        ? targetFloor
        : Math.floor(Number(options.endFloor));
    const pageEnd = Number.isFinite(rawEnd)
        ? Math.max(1, Math.min(targetFloor, rawEnd))
        : targetFloor;

    const rawLimit = options.limit === undefined || options.limit === null
        ? 12
        : Math.floor(Number(options.limit));
    const safeLimit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(MAX_WINDOW_LIMIT, rawLimit))
        : 12;

    const pageStart = Math.max(1, pageEnd - safeLimit + 1);
    const remainingBefore = Math.max(0, pageStart - 1);
    const hasMoreBefore = remainingBefore > 0;

    const exactRes = findExactCommitForFloor(db, headCommit, headRecords, targetFloor, rawCache);
    const exactCommit = exactRes.commit;
    const isExactCommit = exactRes.isExactCommit;
    const manifestStats = readManifestStats(exactCommit);

    // 仅解压 pageStart..pageEnd（最多 30 楼）消息正文
    const messages = [];
    let targetMsg = null;
    let targetRec = null;

    for (let f = pageStart; f <= pageEnd; f++) {
        const rec = headRecords[f - 1];
        const msg = reconstructFloor(db, rec, rawCache);
        const mesText = typeof msg?.mes === 'string' ? msg.mes : '';
        const item = {
            floor: f,
            name: rec.name || String(msg?.name || ''),
            isUser: Boolean(rec.isUser),
            isSystem: Boolean(rec.isSystem),
            mes: mesText,
            cleanText: cleanStoryText(mesText),
            sendDate: msg?.send_date ?? null,
            swipeId: rec.activeSwipeId ?? null,
            swipeCount: Number(rec.swipeCount || (Array.isArray(msg?.swipes) ? msg.swipes.length : 0)),
        };

        if (f === targetFloor) {
            targetMsg = msg;
            targetRec = rec;
            if (Array.isArray(msg?.swipes) && msg.swipes.length > 0) {
                item.swipes = msg.swipes.map((swText, idx) => {
                    const text = typeof swText === 'string' ? swText : '';
                    return {
                        swipeId: idx,
                        preview: cleanStoryExcerpt(text, 80),
                        text,
                        cleanText: cleanStoryText(text),
                    };
                });
            }
        }
        messages.push(item);
    }

    // 若翻页窗口未包含 targetFloor 但需要收集 versions，单独解压 targetFloor 这一楼即可
    const includeVersions = options.includeVersions !== false;
    const versions = [];

    if (includeVersions) {
        if (!targetRec) {
            targetRec = headRecords[targetFloor - 1];
            targetMsg = reconstructFloor(db, targetRec, rawCache);
        }

        const seenVersionContent = new Set();
        const activeSwipeId = targetRec?.activeSwipeId ?? null;
        const activeBranchId = exactCommit.branch_id || headCommit.branch_id || null;

        // 1) 来自目标楼自身 swipes[] 的候选版本
        if (Array.isArray(targetMsg?.swipes) && targetMsg.swipes.length > 0) {
            for (let idx = 0; idx < targetMsg.swipes.length && versions.length < MAX_VERSIONS; idx++) {
                const swText = typeof targetMsg.swipes[idx] === 'string' ? targetMsg.swipes[idx] : '';
                const dedupKey = `text:${swText}`;
                if (seenVersionContent.has(dedupKey)) continue;
                seenVersionContent.add(dedupKey);
                const isActive = activeSwipeId !== null ? idx === activeSwipeId : idx === 0;
                versions.push({
                    key: `swipe:${idx}`,
                    label: `候选 ${idx + 1}`,
                    commitId: exactCommit.id,
                    trackHeadCommitId: headCommit.id,
                    branchId: activeBranchId,
                    kind: 'swipe',
                    swipeId: idx,
                    preview: cleanStoryExcerpt(swText, 80),
                    isActive,
                    opReason: 'swipe',
                    createdAt: exactCommit.created_at,
                    totalFloors,
                });
            }
        } else if (targetMsg) {
            const curText = typeof targetMsg.mes === 'string' ? targetMsg.mes : '';
            seenVersionContent.add(`text:${curText}`);
            versions.push({
                key: `commit:${exactCommit.id}`,
                label: '当前版本',
                commitId: exactCommit.id,
                trackHeadCommitId: headCommit.id,
                branchId: activeBranchId,
                kind: 'current',
                swipeId: activeSwipeId,
                preview: cleanStoryExcerpt(curText, 80),
                isActive: true,
                opReason: exactCommit.op_reason || exactCommit.op_kind,
                createdAt: exactCommit.created_at,
                totalFloors,
            });
        }

        // 2) 收集同 1..targetFloor-1 前缀下的平行分支 / 重抽 / 历史版本（全分支 HEAD 优先，不被主线后续提交挤出）
        const peerCommits = collectPeerVersionCommits(db, targetFloor, exactCommit.id);
        const branchCache = new Map();
        const getBranch = (branchId) => {
            if (!branchId) return null;
            if (branchCache.has(branchId)) return branchCache.get(branchId);
            const row = db.get('SELECT * FROM branches WHERE id = ?', branchId) || null;
            branchCache.set(branchId, row);
            return row;
        };
        const headFloorCountCache = new Map();
        const getCommitFloorCount = (cid, fallback) => {
            if (!cid) return fallback;
            if (headFloorCountCache.has(cid)) return headFloorCountCache.get(cid);
            const row = db.get('SELECT floor_count FROM commits WHERE id = ?', cid);
            const cnt = Number(row?.floor_count || fallback || 0);
            headFloorCountCache.set(cid, cnt);
            return cnt;
        };

        const targetActiveFp = getFloorContentFingerprint(targetRec);
        const seenAltFps = new Set([`fp:${targetActiveFp}`]);

        for (const cand of peerCommits) {
            if (versions.length >= MAX_VERSIONS) break;
            if (cand.id === exactCommit.id) continue;
            if (cand.branch_id && cand.branch_id === activeBranchId && cand.floor_list_hash === headCommit.floor_list_hash) {
                continue;
            }
            let candRecords;
            try {
                candRecords = getBlobJson(db, cand.floor_list_hash, rawCache);
            } catch {
                continue;
            }
            if (!Array.isArray(candRecords) || candRecords.length < targetFloor) continue;
            const candRec = candRecords[targetFloor - 1];
            const candFp = getFloorContentFingerprint(candRec);
            if (candFp === targetActiveFp) continue;

            const br = getBranch(cand.branch_id);
            const trackHeadCommitId = br?.head_commit_id || cand.id;
            const isParallelBranch = trackHeadCommitId !== headCommit.id
                && (br?.branch_kind === 'manual' || br?.branch_kind === 'regen' || br?.branch_kind === 'auto_swipe_fork');
            const fpKey = isParallelBranch ? `track:${trackHeadCommitId}:fp:${candFp}` : `fp:${candFp}`;
            if (seenAltFps.has(fpKey)) continue;

            if (targetFloor > 1 && !hasMatchingPrefix(headRecords, candRecords, targetFloor - 1)) {
                continue;
            }
            seenAltFps.add(fpKey);

            let candText = candRec.preview || '';
            try {
                const candMsg = reconstructFloor(db, candRec, rawCache);
                if (typeof candMsg?.mes === 'string') {
                    candText = candMsg.mes;
                }
            } catch {
                // 解压失败时沿用 preview 兜底
            }

            // 独立平行分支按 (trackHeadCommitId, text) 去重，避免从旧 swipe 续聊的分叉线被当前轨 swipes[] 吞掉
            const dedupKey = isParallelBranch ? `track:${trackHeadCommitId}:text:${candText}` : `text:${candText}`;
            if (seenVersionContent.has(dedupKey)) continue;
            seenVersionContent.add(dedupKey);

            const trackTotalFloors = getCommitFloorCount(trackHeadCommitId, cand.floor_count);

            let verKind = 'history';
            let verLabel = '历史版本';
            if (br?.branch_kind === 'regen' || cand.op_kind === 'regen_reply') {
                verKind = 'regen';
                verLabel = br?.name || '重抽版本';
            } else if (
                cand.op_kind === 'delete'
                || cand.op_reason === 'delete'
                || br?.branch_kind === 'truncate_archive'
            ) {
                verKind = 'deleted';
                verLabel = br?.name || '已删保护';
            } else if (br?.branch_kind === 'manual' || br?.branch_kind === 'auto_swipe_fork') {
                verKind = 'manual';
                verLabel = compactBranchLabel(br.name);
            } else if (cand.op_kind === 'swipe_new' || cand.op_kind === 'auto_swipe') {
                verKind = 'swipe';
                verLabel = '候选回复';
            } else if (cand.label && !SYSTEM_PLACEHOLDER_LABELS.has(cand.label)) {
                verLabel = cand.label;
            }

            versions.push({
                key: `commit:${cand.id}`,
                label: verLabel,
                commitId: cand.id,
                trackHeadCommitId,
                branchId: cand.branch_id || null,
                kind: verKind,
                swipeId: candRec.activeSwipeId ?? null,
                preview: cleanStoryExcerpt(candText, 80),
                isActive: false,
                opReason: cand.op_reason || cand.op_kind,
                createdAt: cand.created_at,
                totalFloors: trackTotalFloors,
            });
        }
    }

    const exactBranch = exactCommit.branch_id
        ? (exactCommit.branch_id === headCommit.branch_id ? headBranch : db.get('SELECT * FROM branches WHERE id = ?', exactCommit.branch_id))
        : headBranch;

    const cpRow = db.get(
        `SELECT * FROM checkpoints
         WHERE commit_id = ? OR (commit_id = ? AND floor_index = ?)
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
        exactCommit.id,
        headCommit.id,
        targetFloor - 1,
    );

    return {
        snapshot: {
            headCommitId,
            exactCommitId: exactCommit.id,
            isExactCommit,
            targetFloor,
            totalFloors,
            chatName: exactCommit.chat_name || headCommit.chat_name || '',
            branchId: exactCommit.branch_id || headCommit.branch_id || null,
            branchName: exactBranch?.name || exactCommit.chat_name || headCommit.chat_name || '主线',
            commitCreatedAt: exactCommit.created_at,
            opKind: exactCommit.op_kind,
            opReason: exactCommit.op_reason || null,
            pinned: Boolean(exactCommit.pinned || cpRow),
            checkpointName: cpRow?.name || null,
            label: exactCommit.label || null,
            ...manifestStats,
        },
        page: {
            startFloor: pageStart,
            endFloor: pageEnd,
            hasMoreBefore,
            remainingBefore,
        },
        messages,
        versions,
    };
}
