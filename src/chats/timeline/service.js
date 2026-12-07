import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sanitize from 'sanitize-filename';

import { runGatedWrite } from '../../sync/in-progress-gate.js';
import {
    clearAllSessionCaches,
    createSlotStore,
    getBlobJson,
    getSessionCache,
    invalidateFamilySessionCache,
    makeSessionCacheKey,
    moveOrDeleteSessionCache,
    setSessionCache,
    storeFloorsIncremental,
    storeHeaderCas,
    storeSidecarsCas,
} from './cas.js';
import {
    clearAllPendingRegens,
    computeCommitDiff,
    formatBranchRow,
    formatCheckpointRow,
    formatCommitRow,
    moveOrDeletePendingRegen,
    queryCommitDetail,
    queryTimelineGraph,
    reconstructCommitFromDb,
    recordDagCommit,
} from './dag.js';
import {
    closeAllTimelineDbs,
    closeTimelineDb,
    getDbDiskBytes,
    openTimelineDb,
    vacuumIntoFile,
} from './driver.js';
import { runTimelineGc } from './gc.js';
import {
    buildTimelineMindmap,
    cleanStoryExcerpt,
    createEmptyMindmap,
    findExactCommitForFloor,
    resolveFloorSnapshotFromDb,
} from './mindmap.js';
import {
    buildTimeMachineIndex,
    resolveSnapshotWindowFromDb,
} from './timemachine.js';
import {
    getTimelineRootDir,
    getTimelineTrashDir,
    makeFamilyId,
    normalizeOwner,
    resolveTargetDbPath,
    resolveTrashDbPath,
} from './paths.js';
import {
    evaluateTargetEnabled,
    getTargetHealth,
    getUserPolicy,
    isPolicyLoaded,
    isTimelineBackupActive,
    migrateCharPolicyKey,
    preloadUserPolicy,
    recordTargetFailure,
    recordTargetSuccess,
    resetPolicyRuntimeState,
    updateUserPolicy,
} from './policy.js';

/** 按 (ownerHandle, familyId) 串行执行的异步任务队列 */
const taskQueues = new Map();
/** 自动水位 GC 冷却记录：`${ownerHandle}\0${familyId}` -> lastGcTs */
const lastAutoGcMap = new Map();
const AUTO_GC_COOLDOWN_MS = 60 * 1000;

/**
 * 构造队列键。
 * @param {string} handle
 * @param {string} familyId
 * @returns {string}
 */
function makeQueueKey(handle, familyId) {
    return `${handle}\0${familyId}`;
}

/**
 * 在用户写门控下安全执行时间线落盘（时间线库本身不参与跨设备实时同步，故 `dirty: false` 避免循环触发同步）。
 * @template T
 * @param {{ handle: string, userRoot: string }} ownerInfo
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withSafeWriteGate(ownerInfo, fn) {
    if (!ownerInfo?.userRoot) {
        return fn();
    }
    let fnStarted = false;
    const wrappedFn = async () => {
        fnStarted = true;
        return fn();
    };
    try {
        return await runGatedWrite({ userRoot: ownerInfo.userRoot, handle: ownerInfo.handle }, wrappedFn, { dirty: false });
    } catch (err) {
        if (fnStarted) {
            throw err;
        }
        // 仅门控本身不可用时降级直接执行，绝不无锁重跑已开始的业务写操作
        return fn();
    }
}

const FORCE_BYPASS_REASONS = new Set([
    'pre_restore',
    'manual',
    'checkpoint',
    'restore_in_place',
    'restore_new',
]);

function createTimelineNotFoundError(message) {
    const err = new Error(message);
    err.code = 'TIMELINE_NOT_FOUND';
    err.status = 404;
    return err;
}

/**
 * 将交互式写/维护/导出任务排入家族串行队列，保证与后台快照写入（含 yieldEventLoop 间隙）严格互斥并透传返回值。
 * 注意：调用方内部绝不可再调用 `flushTimelineQueue`，避免同队列自等待死锁。
 * @template T
 * @param {string} handle
 * @param {string} familyId
 * @param {() => Promise<T>} taskFn
 * @returns {Promise<T>}
 */
function enqueueFamilyOperation(handle, familyId, taskFn) {
    const qKey = makeQueueKey(handle, familyId);
    const prev = taskQueues.get(qKey) || Promise.resolve();
    const resultPromise = prev.catch(() => {}).then(taskFn);
    const queueTail = resultPromise.catch(() => {});
    const tracked = queueTail.finally(() => {
        if (taskQueues.get(qKey) === tracked) {
            taskQueues.delete(qKey);
        }
    });
    taskQueues.set(qKey, tracked);
    return resultPromise;
}

/**
 * 将异步任务排入指定家族的串行队列，保证同一 SQLite 库的增量缓存、pendingRegen 与写入严格有序。
 * @param {string} handle
 * @param {string} familyId
 * @param {() => Promise<void>} taskFn
 * @returns {Promise<void>}
 */
function enqueueFamilyTask(handle, familyId, taskFn) {
    const qKey = makeQueueKey(handle, familyId);
    const prev = taskQueues.get(qKey) || Promise.resolve();
    const next = prev
        .catch(() => {})
        .then(taskFn)
        .catch((err) => {
            console.warn(`[chat-timeline] 后台任务异常 (${handle}/${familyId}):`, err?.message || err);
        });

    const tracked = next.finally(() => {
        if (taskQueues.get(qKey) === tracked) {
            taskQueues.delete(qKey);
        }
    });
    taskQueues.set(qKey, tracked);
    return tracked;
}

/**
 * 等待所有（或指定用户/家族的）待处理时间线写入队列排空。
 * @param {string} [ownerHandle]
 * @param {string} [familyId]
 * @returns {Promise<void>}
 */
export async function flushTimelineQueue(ownerHandle, familyId) {
    // 循环等待直到匹配队列完全清空（兼容任务内部再派生的后续任务）
    while (true) {
        const pending = [];
        for (const [qKey, promise] of taskQueues.entries()) {
            const [h, f] = qKey.split('\0');
            if (ownerHandle && h !== ownerHandle) continue;
            if (familyId && f !== familyId) continue;
            pending.push(promise);
        }
        if (pending.length === 0) {
            return;
        }
        await Promise.allSettled(pending);
    }
}

/**
 * 处理单次聊天快照/状态/重命名/删除事件的实际执行逻辑（运行在家族串行队列中）。
 * @param {object} owner
 * @param {object} event
 * @returns {Promise<void>}
 */
async function processTimelineEvent(owner, event) {
    const ownerInfo = normalizeOwner(owner);
    const kind = String(event.kind || 'save');
    const isGroup = Boolean(event.isGroup);
    const familyKey = String(event.familyKey || '').trim();
    if (!familyKey) {
        return;
    }

    const { familyId, dbPath } = resolveTargetDbPath(owner, { isGroup, familyKey });

    // 1. 处理角色级重命名与删除生命周期事件（不受开关限制，只要库存在就维护一致性）
    if (kind === 'char_rename') {
        const newFamilyKey = String(event.newFamilyKey || '').trim();
        if (!newFamilyKey || newFamilyKey === familyKey) return;
        await withSafeWriteGate(ownerInfo, async () => {
            await migrateCharPolicyKey(owner, familyKey, newFamilyKey);
            if (!fs.existsSync(dbPath)) return;
            const target = resolveTargetDbPath(owner, { isGroup: false, familyKey: newFamilyKey });
            closeTimelineDb(dbPath, { checkpoint: true });
            closeTimelineDb(target.dbPath, { checkpoint: true });
            invalidateFamilySessionCache(ownerInfo.handle, familyId);
            fs.mkdirSync(path.dirname(target.dbPath), { recursive: true });
            if (!fs.existsSync(target.dbPath)) {
                fs.renameSync(dbPath, target.dbPath);
                for (const suffix of ['-wal', '-shm']) {
                    if (fs.existsSync(`${dbPath}${suffix}`)) {
                        try {
                            fs.unlinkSync(`${dbPath}${suffix}`);
                        } catch {
                            // 忽略清理附属文件失败
                        }
                    }
                }
                const db = await openTimelineDb(target.dbPath, {
                    createIfMissing: false,
                    familyMeta: { familyId: target.familyId, isGroup: false, familyKey: newFamilyKey },
                });
                if (db) {
                    db.run('UPDATE branches SET chat_family = ?', target.familyId);
                }
            }
        });
        return;
    }

    if (kind === 'char_delete') {
        if (!fs.existsSync(dbPath)) return;
        const softDelete = event.removeBackupOnCharDelete !== true;
        await deleteTargetTimelineInternal(owner, { isGroup, familyKey, softDelete });
        return;
    }

    // 2. 处理聊天重命名事件（库存在即更新 chat_name，防止断链）
    if (kind === 'rename') {
        const oldChatName = String(event.oldChatName || '').trim();
        const newChatName = String(event.chatName || '').trim();
        if (!oldChatName || !newChatName || oldChatName === newChatName) return;
        if (!fs.existsSync(dbPath)) return;

        await withSafeWriteGate(ownerInfo, async () => {
            const db = await openTimelineDb(dbPath, { createIfMissing: false });
            if (!db) return;
            db.transaction(() => {
                db.run('UPDATE commits SET chat_name = ? WHERE chat_name = ?', newChatName, oldChatName);
                db.run('UPDATE branches SET chat_name = ? WHERE chat_name = ?', newChatName, oldChatName);
                db.run(
                    'UPDATE branches SET name = ? WHERE chat_name = ? AND name = ?',
                    newChatName,
                    newChatName,
                    oldChatName,
                );
            });
            const oldKey = makeSessionCacheKey(ownerInfo.handle, familyId, oldChatName);
            const newKey = makeSessionCacheKey(ownerInfo.handle, familyId, newChatName);
            moveOrDeleteSessionCache(oldKey, newKey);
            moveOrDeletePendingRegen(oldKey, newKey);
        });
        return;
    }

    // 3. 策略预热与启用判定（手动/回滚前安全快照通过 forceSnapshot 放行）
    const policy = isPolicyLoaded(ownerInfo.handle)
        ? await getUserPolicy(owner)
        : await preloadUserPolicy(owner);

    const forceSnapshot = Boolean(event.forceSnapshot || FORCE_BYPASS_REASONS.has(event.opReason));
    if (!forceSnapshot) {
        if (!evaluateTargetEnabled(policy, { isGroup, familyKey })) {
            return;
        }
        const health = getTargetHealth(ownerInfo.handle, familyId);
        if (health.circuitOpen) {
            return;
        }
    }

    const chatName = String(event.chatName || '').trim();
    if (!chatName) {
        return;
    }

    const now = Number(event.timestamp || Date.now());
    const sessionKey = makeSessionCacheKey(ownerInfo.handle, familyId, chatName);

    try {
        await withSafeWriteGate(ownerInfo, async () => {
            const db = await openTimelineDb(dbPath, {
                createIfMissing: true,
                familyMeta: { familyId, isGroup, familyKey },
            });

            // 加载当前会话的进程内增量缓存（并校验 integrity 连续性，防外部写入错位）
            let prevCache = getSessionCache(sessionKey);
            const slotStore = prevCache?.slotStore || createSlotStore();

            // 特殊路径：纯 Sidecar 增量更新（state_change / state_delete）
            if ((kind === 'state_change' || kind === 'state_delete') && event.sidecarPatch && !event.header && !Array.isArray(event.body)) {
                const activeHead = db.get(
                    `SELECT c.* FROM commits c
                     JOIN branches b ON b.head_commit_id = c.id
                     WHERE b.chat_name = ?
                     ORDER BY b.is_archived ASC, b.updated_at DESC, b.rowid DESC
                     LIMIT 1`,
                    chatName,
                );
                if (!activeHead) {
                    // 尚未拍过主聊天基线时跳过纯 sidecar 更新，等待主聊天写入携带全量 sidecarLoader
                    return;
                }
                const rawCache = new Map();
                const prevSidecarEntries = prevCache?.sidecarManifest
                    || (getBlobJson(db, activeHead.sidecar_manifest_hash, rawCache)?.entries || {});
                const prevFloorRecords = prevCache?.floorRecords
                    || (getBlobJson(db, activeHead.floor_list_hash, rawCache) || []);

                let sidecarRes;
                db.transaction(() => {
                    sidecarRes = storeSidecarsCas(db, {
                        sidecarPatch: event.sidecarPatch,
                        prevSidecarManifest: prevSidecarEntries,
                        slotStore,
                        now,
                    });
                    recordDagCommit(db, {
                        sessionKey,
                        familyId,
                        chatName,
                        kind,
                        opReason: event.opReason || 'state_update',
                        opTurnId: event.opTurnId || null,
                        integrity: activeHead.integrity,
                        metaManifestHash: activeHead.meta_manifest_hash,
                        floorListHash: activeHead.floor_list_hash,
                        sidecarManifestHash: sidecarRes.sidecarManifestHash,
                        floorRecords: prevFloorRecords,
                        mainChat: null,
                        pinned: event.pinned,
                        label: event.label,
                        note: event.note,
                        isCheckpoint: event.isCheckpoint,
                        forceSnapshot,
                        now,
                    });
                });

                if (prevCache) {
                    prevCache.sidecarManifest = sidecarRes.sidecarManifest;
                    prevCache.sidecarManifestHash = sidecarRes.sidecarManifestHash;
                    setSessionCache(sessionKey, prevCache);
                }
                recordTargetSuccess(ownerInfo.handle, familyId);
                return;
            }

            // 常规主聊天快照（需携带 header 与 body）
            if (!event.header || !Array.isArray(event.body)) {
                return;
            }

            // 若显式传入 event.sidecars（含空对象 `{}`）则直接使用完整映射并跳过 sidecarLoader，杜绝恢复期竞态
            const hasExplicitSidecars = Boolean(
                event.sidecars && typeof event.sidecars === 'object' && !Array.isArray(event.sidecars),
            );
            let loadedSidecars = hasExplicitSidecars ? event.sidecars : null;
            if (!hasExplicitSidecars && !event.sidecarPatch && typeof event.sidecarLoader === 'function') {
                try {
                    loadedSidecars = await event.sidecarLoader();
                } catch {
                    loadedSidecars = null;
                }
            }

            // 检查增量缓存是否可安全复用（若之前缓存的 commit 在库里已不存在则视为冷启动）
            if (prevCache && prevCache.commitId) {
                const existsRow = db.get('SELECT 1 AS ok FROM commits WHERE id = ?', prevCache.commitId);
                if (!existsRow) {
                    prevCache = null;
                }
            }

            const prevSidecarManifest = prevCache?.sidecarManifest || null;

            // 先在事务外做增量楼层计算（大冷启动时内部会自动每 64 楼让出事件循环），再写入事务
            // 注意：为保持原子性且兼容异步让出，按批次入库或直接用单事务包裹写入：
            // 当预计重算楼层 <= 64（全部增量快路径）直接单事务原子执行；大冷启动分片让出后最终原子落 commit
            const headerRes = db.transaction(() => storeHeaderCas(db, event.header, {
                prevCache,
                mutationHint: event.mutationHint || null,
                slotStore,
                now,
            }));

            const floorsRes = await storeFloorsIncremental(db, event.body, {
                prevCache,
                mutationHint: event.mutationHint || null,
                slotStore,
                now,
            });

            const mainChat = event.header?.chat_metadata?.main_chat
                ? String(event.header.chat_metadata.main_chat)
                : null;
            const effectiveIntegrity = event.integrity != null
                ? String(event.integrity)
                : headerRes.integrity;

            let sidecarRes;
            let dagRes;
            db.transaction(() => {
                sidecarRes = storeSidecarsCas(db, {
                    sidecars: loadedSidecars,
                    sidecarPatch: event.sidecarPatch || null,
                    prevSidecarManifest,
                    slotStore,
                    now,
                });

                dagRes = recordDagCommit(db, {
                    sessionKey,
                    familyId,
                    chatName,
                    kind,
                    opReason: event.opReason || null,
                    opTurnId: event.opTurnId || null,
                    integrity: effectiveIntegrity,
                    metaManifestHash: headerRes.metaManifestHash,
                    floorListHash: floorsRes.floorListHash,
                    sidecarManifestHash: sidecarRes.sidecarManifestHash,
                    floorRecords: floorsRes.floorRecords,
                    mainChat,
                    pinned: event.pinned,
                    label: event.label,
                    note: event.note,
                    isCheckpoint: event.isCheckpoint,
                    forceSnapshot,
                    now,
                });
            });

            // 刷新会话级增量缓存
            setSessionCache(sessionKey, {
                integrity: effectiveIntegrity,
                commitId: dagRes.commit?.id || null,
                floorRecords: floorsRes.floorRecords,
                metaManifest: headerRes.metaManifest,
                metaManifestHash: headerRes.metaManifestHash,
                metaKeyHashes: headerRes.metaKeyHashes,
                subKeyHashes: headerRes.subKeyHashes,
                subRefCaches: headerRes.subRefCaches,
                sidecarManifest: sidecarRes.sidecarManifest,
                sidecarManifestHash: sidecarRes.sidecarManifestHash,
                slotStore,
            });

            if (kind === 'delete') {
                moveOrDeleteSessionCache(sessionKey, null);
                moveOrDeletePendingRegen(sessionKey, null);
            }

            recordTargetSuccess(ownerInfo.handle, familyId);

            // 检查是否触达 90% 容量水位，满足冷却时间则异步触发增量 GC
            const diskBytes = getDbDiskBytes(dbPath);
            const gcKey = makeQueueKey(ownerInfo.handle, familyId);
            const lastGc = lastAutoGcMap.get(gcKey) || 0;
            if (diskBytes >= Math.floor(policy.maxPerCardBytes * 0.9) && (now - lastGc) >= AUTO_GC_COOLDOWN_MS) {
                lastAutoGcMap.set(gcKey, now);
                setImmediate(() => {
                    enqueueFamilyTask(ownerInfo.handle, familyId, async () => {
                        const gcDb = await openTimelineDb(dbPath, { createIfMissing: false });
                        if (!gcDb) return;
                        await withSafeWriteGate(ownerInfo, async () => {
                            runTimelineGc(gcDb, { policy, aggressive: false, maxBytes: policy.maxPerCardBytes });
                        });
                    });
                });
            }
        });
    } catch (err) {
        recordTargetFailure(ownerInfo.handle, familyId, err);
        console.warn(`[chat-timeline] 快照落盘失败 (${ownerInfo.handle}/${familyId}/${chatName}):`, err?.message || err);
    }
}

/**
 * 异步调度一次聊天时间线增量快照。
 * **硬保证：永不 throw、永不阻塞主请求链路**；按 `(ownerHandle, familyId)` 串行异步执行。
 * @param {object} owner
 * @param {object} event
 */
export function scheduleTimelineSnapshot(owner, event) {
    try {
        if (!owner || !event || typeof event !== 'object') {
            return;
        }
        const ownerInfo = normalizeOwner(owner);
        const isGroup = Boolean(event.isGroup);
        const familyKey = String(event.familyKey || '').trim();
        if (!familyKey) {
            return;
        }
        const familyId = makeFamilyId({ isGroup, familyKey });
        enqueueFamilyTask(ownerInfo.handle, familyId, () => processTimelineEvent(owner, event));
    } catch (err) {
        console.warn('[chat-timeline] 调度时间线快照入队异常:', err?.message || err);
    }
}

/**
 * 读取指定角色/群组的时间线备份统计与健康状态。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string }} target
 * @returns {Promise<object>}
 */
export async function getTargetStatus(owner, target) {
    const ownerInfo = normalizeOwner(owner);
    const policy = await getUserPolicy(owner);
    const enabled = evaluateTargetEnabled(policy, target);
    const { familyId, dbPath } = resolveTargetDbPath(owner, target);
    const health = getTargetHealth(ownerInfo.handle, familyId);
    const fallbackToNative = !enabled || health.circuitOpen;

    if (!fs.existsSync(dbPath)) {
        return {
            enabled,
            familyId,
            dbExists: false,
            dbBytes: 0,
            commitCount: 0,
            branchCount: 0,
            checkpointCount: 0,
            blobCount: 0,
            rawTotalBytes: 0,
            compTotalBytes: 0,
            savedRatio: 0,
            lastCommitAt: null,
            health,
            fallbackToNative,
        };
    }

    const db = await openTimelineDb(dbPath, { createIfMissing: false });
    if (!db) {
        return {
            enabled,
            familyId,
            dbExists: false,
            dbBytes: 0,
            commitCount: 0,
            branchCount: 0,
            checkpointCount: 0,
            blobCount: 0,
            rawTotalBytes: 0,
            compTotalBytes: 0,
            savedRatio: 0,
            lastCommitAt: null,
            health,
            fallbackToNative,
        };
    }

    const commitStats = db.get('SELECT COUNT(*) AS cnt, MAX(created_at) AS last_at FROM commits');
    const branchStats = db.get('SELECT COUNT(*) AS cnt FROM branches');
    const cpStats = db.get('SELECT COUNT(*) AS cnt FROM checkpoints');
    const blobStats = db.get(
        'SELECT COUNT(*) AS cnt, COALESCE(SUM(raw_size), 0) AS raw_sum, COALESCE(SUM(comp_size), 0) AS comp_sum FROM blobs',
    );
    const dbBytes = getDbDiskBytes(dbPath);
    const rawTotalBytes = Number(blobStats?.raw_sum || 0);
    const compTotalBytes = Number(blobStats?.comp_sum || 0);
    const savedRatio = rawTotalBytes > 0 ? Math.max(0, 1 - (compTotalBytes / rawTotalBytes)) : 0;

    return {
        enabled,
        familyId,
        dbExists: true,
        dbBytes,
        commitCount: Number(commitStats?.cnt || 0),
        branchCount: Number(branchStats?.cnt || 0),
        checkpointCount: Number(cpStats?.cnt || 0),
        blobCount: Number(blobStats?.cnt || 0),
        rawTotalBytes,
        compTotalBytes,
        savedRatio: Number(savedRatio.toFixed(4)),
        lastCommitAt: commitStats?.last_at ?? null,
        health,
        fallbackToNative,
    };
}

/**
 * 切换指定角色/群组的增量备份开关，并返回更新后的策略与目标状态。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, enabled: boolean }} opts
 * @returns {Promise<{ policy: object, status: object }>}
 */
export async function setTargetBackupEnabled(owner, opts) {
    const isGroup = Boolean(opts.isGroup);
    const familyKey = String(opts.familyKey || '').trim();
    if (!familyKey) {
        throw new TypeError('timeline: setTargetBackupEnabled 需要非空 familyKey');
    }
    const enabled = Boolean(opts.enabled);
    const patch = isGroup
        ? { groupOverrides: { [familyKey]: enabled } }
        : { charOverrides: { [familyKey]: enabled } };

    const policy = await updateUserPolicy(owner, patch);
    const status = await getTargetStatus(owner, { isGroup, familyKey });
    return { policy, status };
}

/**
 * 汇总用户全部时间线备份库的磁盘占用与目标列表。
 * @param {object} owner
 * @returns {Promise<{ policy: object, totalBytes: number, targets: object[] }>}
 */
export async function getOverview(owner) {
    const ownerInfo = normalizeOwner(owner);
    const policy = await getUserPolicy(owner);
    const rootDir = getTimelineRootDir(owner);
    const targets = [];
    let totalBytes = 0;

    if (fs.existsSync(rootDir)) {
        const entries = fs.readdirSync(rootDir, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith('.sqlite')) continue;
            const dbPath = path.join(rootDir, entry.name);
            const diskBytes = getDbDiskBytes(dbPath);
            totalBytes += diskBytes;

            let metaInfo = {
                familyId: path.basename(entry.name, '.sqlite'),
                isGroup: entry.name.startsWith('group_'),
                familyKey: '',
                commitCount: 0,
                branchCount: 0,
                checkpointCount: 0,
                lastCommitAt: null,
            };
            try {
                const db = await openTimelineDb(dbPath, { createIfMissing: false });
                if (db) {
                    const metaRows = db.all('SELECT key, value FROM meta');
                    const metaMap = Object.fromEntries(metaRows.map((r) => [r.key, r.value]));
                    const cStat = db.get('SELECT COUNT(*) AS cnt, MAX(created_at) AS last_at FROM commits');
                    const bStat = db.get('SELECT COUNT(*) AS cnt FROM branches');
                    const cpStat = db.get('SELECT COUNT(*) AS cnt FROM checkpoints');
                    metaInfo = {
                        familyId: metaMap.family_id || metaInfo.familyId,
                        isGroup: metaMap.is_group === '1',
                        familyKey: metaMap.family_key || '',
                        commitCount: Number(cStat?.cnt || 0),
                        branchCount: Number(bStat?.cnt || 0),
                        checkpointCount: Number(cpStat?.cnt || 0),
                        lastCommitAt: cStat?.last_at ?? null,
                    };
                }
            } catch {
                // 单个坏库不拖垮整体总览
            }

            targets.push({
                ...metaInfo,
                dbBytes: diskBytes,
                enabled: metaInfo.familyKey
                    ? evaluateTargetEnabled(policy, { isGroup: metaInfo.isGroup, familyKey: metaInfo.familyKey })
                    : false,
                health: getTargetHealth(ownerInfo.handle, metaInfo.familyId),
            });
        }
    }

    targets.sort((a, b) => (b.lastCommitAt || 0) - (a.lastCommitAt || 0));
    return { policy, totalBytes, targets };
}

/**
 * 查询时间线分支图数据（支持 `smart` / `strict` / `compact` 三档投影）。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, chatName?: string, mode?: 'smart' | 'strict' | 'compact', includeStateUpdates?: boolean, includeAutosave?: boolean, limit?: number }} opts
 * @returns {Promise<{ branches: object[], commits: object[], checkpoints: object[], edges: object[], swipeClusters: object[], stats: object }>}
 */
export async function getTimelineGraph(owner, opts) {
    const policy = await getUserPolicy(owner);
    const mode = opts.mode || policy.branchDisplayMode || 'smart';
    const { dbPath } = resolveTargetDbPath(owner, opts);
    if (!fs.existsSync(dbPath)) {
        return {
            branches: [],
            commits: [],
            checkpoints: [],
            edges: [],
            swipeClusters: [],
            stats: {
                totalCommits: 0,
                visibleCommits: 0,
                totalBranches: 0,
                totalCheckpoints: 0,
                mode,
                truncated: false,
            },
        };
    }
    const db = await openTimelineDb(dbPath, { createIfMissing: false });
    if (!db) {
        return {
            branches: [],
            commits: [],
            checkpoints: [],
            edges: [],
            swipeClusters: [],
            stats: {
                totalCommits: 0,
                visibleCommits: 0,
                totalBranches: 0,
                totalCheckpoints: 0,
                mode,
                truncated: false,
            },
        };
    }
    return queryTimelineGraph(db, {
        chatName: opts.chatName || null,
        mode,
        includeStateUpdates: Boolean(opts.includeStateUpdates),
        includeAutosave: Boolean(opts.includeAutosave),
        limit: opts.limit,
    });
}

/**
 * 查询单个历史提交的分页楼层详情。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, commitId: string, floorOffset?: number, floorLimit?: number, previewOnly?: boolean }} opts
 * @returns {Promise<object>}
 */
export async function getCommitDetail(owner, opts) {
    const { dbPath } = resolveTargetDbPath(owner, opts);
    const db = await openTimelineDb(dbPath, { createIfMissing: false });
    if (!db) {
        throw createTimelineNotFoundError('timeline: 该角色/群组尚无时间线备份库');
    }
    return queryCommitDetail(db, opts.commitId, {
        floorOffset: opts.floorOffset,
        floorLimit: opts.floorLimit,
        previewOnly: Boolean(opts.previewOnly),
    });
}

/**
 * 对比两个提交之间的楼层、元数据与 Sidecar 差异（支持分页、摘要与千楼防爆截断）。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, fromCommitId: string, toCommitId: string, limit?: number, offset?: number, includeAddedRemovedFullText?: boolean, summaryOnly?: boolean }} opts
 * @returns {Promise<object>}
 */
export async function diffCommits(owner, opts) {
    const { dbPath } = resolveTargetDbPath(owner, opts);
    const db = await openTimelineDb(dbPath, { createIfMissing: false });
    if (!db) {
        throw createTimelineNotFoundError('timeline: 该角色/群组尚无时间线备份库');
    }
    return computeCommitDiff(db, opts.fromCommitId, opts.toCommitId, {
        limit: opts.limit,
        offset: opts.offset,
        includeAddedRemovedFullText: opts.includeAddedRemovedFullText,
        summaryOnly: opts.summaryOnly,
    });
}

/**
 * 查询连续段压缩思维导图（相同前缀合并为 1 张段卡，仅在分叉点、星标存档点与分支终点切段）。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string }} opts
 * @returns {Promise<{ roots: string[], nodes: object[], edges: object[], stats: object }>}
 */
export async function getTimelineMindmap(owner, opts) {
    const { dbPath } = resolveTargetDbPath(owner, opts);
    if (!fs.existsSync(dbPath)) {
        return createEmptyMindmap();
    }
    const db = await openTimelineDb(dbPath, { createIfMissing: false });
    if (!db) {
        return createEmptyMindmap();
    }
    return buildTimelineMindmap(db);
}

/**
 * 解析指定段/提交上目标楼层（1-based）的上下文预览与可选历史版本（最多解压 3 楼）。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, headCommitId: string, targetFloor: number, contextRadius?: number }} opts
 * @returns {Promise<object>}
 */
export async function resolveFloorSnapshot(owner, opts) {
    const { dbPath } = resolveTargetDbPath(owner, opts);
    if (!fs.existsSync(dbPath)) {
        const err = new Error('timeline: 该角色/群组尚无时间线备份库');
        err.code = 'TIMELINE_NOT_FOUND';
        err.status = 404;
        throw err;
    }
    const db = await openTimelineDb(dbPath, { createIfMissing: false });
    if (!db) {
        const err = new Error('timeline: 该角色/群组尚无时间线备份库');
        err.code = 'TIMELINE_NOT_FOUND';
        err.status = 404;
        throw err;
    }
    return resolveFloorSnapshotFromDb(db, {
        headCommitId: opts.headCommitId,
        targetFloor: opts.targetFloor,
        contextRadius: opts.contextRadius,
    });
}

function createEmptyTimeMachineIndex() {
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
 * 构建仿 macOS Time Machine 整体快照时间轴索引（若目标库不存在则返回空结构，不建空库）。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string }} opts
 * @returns {Promise<{ defaultTrackId: string|null, tracks: object[], stats: object }>}
 */
export async function getTimeMachineIndex(owner, opts) {
    const { dbPath } = resolveTargetDbPath(owner, opts);
    if (!fs.existsSync(dbPath)) {
        return createEmptyTimeMachineIndex();
    }
    const db = await openTimelineDb(dbPath, { createIfMissing: false });
    if (!db) {
        return createEmptyTimeMachineIndex();
    }
    return buildTimeMachineIndex(db);
}

/**
 * 解析指定快照节点的分页对话窗口（仅按需解压窗口内楼层）及同前缀平行分支/候选版本。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, headCommitId: string, targetFloor?: number, endFloor?: number, limit?: number, includeVersions?: boolean }} opts
 * @returns {Promise<{ snapshot: object, page: object, messages: object[], versions: object[] }>}
 */
export async function resolveSnapshotWindow(owner, opts) {
    const { dbPath } = resolveTargetDbPath(owner, opts);
    if (!fs.existsSync(dbPath)) {
        const err = new Error('timeline: 该角色/群组尚无时间线备份库');
        err.code = 'TIMELINE_NOT_FOUND';
        err.status = 404;
        throw err;
    }
    const db = await openTimelineDb(dbPath, { createIfMissing: false });
    if (!db) {
        const err = new Error('timeline: 该角色/群组尚无时间线备份库');
        err.code = 'TIMELINE_NOT_FOUND';
        err.status = 404;
        throw err;
    }
    return resolveSnapshotWindowFromDb(db, {
        headCommitId: opts.headCommitId,
        targetFloor: opts.targetFloor,
        endFloor: opts.endFloor,
        limit: opts.limit,
        includeVersions: opts.includeVersions,
    });
}

/**
 * 100% 无损重构历史提交的完整聊天数据（含 `header`、`body` 与全部 `.luker-state.*` `sidecars`）。
 * 支持可选 `targetFloor`（1-based，优先命中精确历史 commit 连带还原对应状态，否则截断恢复）
 * 与可选 `targetSwipeId`（非负整数，将末楼切换至指定候选回复及其 `swipe_info`）。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, commitId: string, targetFloor?: number, targetSwipeId?: number }} opts
 * @returns {Promise<{ commit: object, header: object, body: object[], sidecars: Record<string, any>, exactStateMatch: boolean }>}
 */
export async function reconstructCommit(owner, opts) {
    const { dbPath } = resolveTargetDbPath(owner, opts);
    const db = await openTimelineDb(dbPath, { createIfMissing: false });
    if (!db) {
        const err = new Error('timeline: 该角色/群组尚无时间线备份库');
        err.code = 'TIMELINE_NOT_FOUND';
        err.status = 404;
        throw err;
    }

    const hasTargetFloor = opts.targetFloor !== undefined && opts.targetFloor !== null && opts.targetFloor !== '';
    const hasTargetSwipeId = opts.targetSwipeId !== undefined && opts.targetSwipeId !== null && opts.targetSwipeId !== '';

    let result;
    let exactStateMatch = true;

    if (hasTargetFloor) {
        const parsedFloor = Math.floor(Number(opts.targetFloor));
        if (!Number.isFinite(parsedFloor) || parsedFloor < 1) {
            const err = new Error('timeline: targetFloor 必须为正整数');
            err.code = 'INVALID_ARGUMENT';
            err.status = 400;
            throw err;
        }
        const baseRow = db.get('SELECT * FROM commits WHERE id = ?', opts.commitId);
        if (!baseRow) {
            const err = new Error(`timeline: 找不到指定的历史提交 (${opts.commitId})`);
            err.code = 'TIMELINE_NOT_FOUND';
            err.status = 404;
            throw err;
        }
        const rawCache = new Map();
        const baseRecords = getBlobJson(db, baseRow.floor_list_hash, rawCache);
        const totalFloors = Array.isArray(baseRecords) ? baseRecords.length : 0;
        const clampedFloor = totalFloors > 0 ? Math.max(1, Math.min(totalFloors, parsedFloor)) : 0;

        if (clampedFloor > 0 && clampedFloor < totalFloors) {
            const exact = findExactCommitForFloor(db, baseRow, baseRecords, clampedFloor, rawCache);
            if (exact.isExactCommit) {
                result = reconstructCommitFromDb(db, exact.commit.id);
                exactStateMatch = true;
            } else {
                result = reconstructCommitFromDb(db, opts.commitId);
                result.body = result.body.slice(0, clampedFloor);
                exactStateMatch = false;
            }
        } else {
            result = reconstructCommitFromDb(db, opts.commitId);
            exactStateMatch = true;
        }
    } else {
        result = reconstructCommitFromDb(db, opts.commitId);
        exactStateMatch = true;
    }

    if (hasTargetSwipeId && Array.isArray(result.body) && result.body.length > 0) {
        const parsedSwipe = Math.floor(Number(opts.targetSwipeId));
        if (Number.isFinite(parsedSwipe) && parsedSwipe >= 0) {
            const lastMsg = result.body[result.body.length - 1];
            if (lastMsg && Array.isArray(lastMsg.swipes) && parsedSwipe < lastMsg.swipes.length) {
                lastMsg.swipe_id = parsedSwipe;
                lastMsg.mes = lastMsg.swipes[parsedSwipe];
                if (Array.isArray(lastMsg.swipe_info) && lastMsg.swipe_info[parsedSwipe] && typeof lastMsg.swipe_info[parsedSwipe] === 'object') {
                    const swInfo = lastMsg.swipe_info[parsedSwipe];
                    if (swInfo.send_date !== undefined) lastMsg.send_date = swInfo.send_date;
                    if (swInfo.gen_started !== undefined) lastMsg.gen_started = swInfo.gen_started;
                    if (swInfo.gen_finished !== undefined) lastMsg.gen_finished = swInfo.gen_finished;
                    if (swInfo.extra && typeof swInfo.extra === 'object') {
                        lastMsg.extra = { ...(lastMsg.extra || {}), ...swInfo.extra };
                    }
                }
            }
        }
    }

    return {
        ...result,
        exactStateMatch,
    };
}

/**
 * 为指定提交创建永久免疫 GC 的手动检查点，并自动将提交置顶 (`pinned = 1`)。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, commitId: string, floorIndex?: number, name: string, note?: string }} opts
 * @returns {Promise<object>}
 */
export async function createManualCheckpoint(owner, opts) {
    const ownerInfo = normalizeOwner(owner);
    const { familyId, dbPath } = resolveTargetDbPath(owner, opts);

    return enqueueFamilyOperation(ownerInfo.handle, familyId, () => withSafeWriteGate(ownerInfo, async () => {
        const db = await openTimelineDb(dbPath, { createIfMissing: false });
        if (!db) {
            throw createTimelineNotFoundError('timeline: 该角色/群组尚无时间线备份库');
        }
        const commit = db.get('SELECT id, floor_count FROM commits WHERE id = ?', opts.commitId);
        if (!commit) {
            throw createTimelineNotFoundError(`timeline: 找不到指定的历史提交 (${opts.commitId})`);
        }
        const cpName = String(opts.name || '').trim() || `检查点 @F${commit.floor_count}`;
        const floorIndex = Number.isInteger(opts.floorIndex)
            ? opts.floorIndex
            : Math.max(0, commit.floor_count - 1);
        const cpId = `cp_${crypto.randomBytes(8).toString('hex')}`;
        const now = Date.now();

        db.transaction(() => {
            db.run('UPDATE commits SET pinned = 1 WHERE id = ?', commit.id);
            db.run(
                `INSERT INTO checkpoints(id, commit_id, floor_index, name, note, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                cpId,
                commit.id,
                floorIndex,
                cpName.slice(0, 120),
                opts.note ? String(opts.note).slice(0, 500) : null,
                now,
            );
        });

        const row = db.get('SELECT * FROM checkpoints WHERE id = ?', cpId);
        return formatCheckpointRow(row);
    }));
}

/**
 * 更新提交的置顶状态或标签。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, commitId: string, pinned?: boolean, label?: string | null }} opts
 * @returns {Promise<object>}
 */
export async function updateCommitMeta(owner, opts) {
    const ownerInfo = normalizeOwner(owner);
    const { familyId, dbPath } = resolveTargetDbPath(owner, opts);

    return enqueueFamilyOperation(ownerInfo.handle, familyId, () => withSafeWriteGate(ownerInfo, async () => {
        const db = await openTimelineDb(dbPath, { createIfMissing: false });
        if (!db) {
            throw createTimelineNotFoundError('timeline: 该角色/群组尚无时间线备份库');
        }
        const existing = db.get('SELECT * FROM commits WHERE id = ?', opts.commitId);
        if (!existing) {
            throw createTimelineNotFoundError(`timeline: 找不到指定的历史提交 (${opts.commitId})`);
        }
        const nextPinned = typeof opts.pinned === 'boolean' ? (opts.pinned ? 1 : 0) : existing.pinned;
        const nextLabel = opts.label !== undefined
            ? (opts.label === null ? null : String(opts.label).trim().slice(0, 120) || null)
            : existing.label;

        db.run('UPDATE commits SET pinned = ?, label = ? WHERE id = ?', nextPinned, nextLabel, existing.id);
        const updated = db.get('SELECT * FROM commits WHERE id = ?', existing.id);
        return formatCommitRow(updated);
    }));
}

/**
 * 重命名或归档/取消归档指定分支（用户显式重命名后自动将 `is_auto` 设为 0 以获得命名分支永久保护）。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, branchId: string, name?: string, isArchived?: boolean }} opts
 * @returns {Promise<object>}
 */
export async function renameBranch(owner, opts) {
    const ownerInfo = normalizeOwner(owner);
    const { familyId, dbPath } = resolveTargetDbPath(owner, opts);

    return enqueueFamilyOperation(ownerInfo.handle, familyId, () => withSafeWriteGate(ownerInfo, async () => {
        const db = await openTimelineDb(dbPath, { createIfMissing: false });
        if (!db) {
            throw createTimelineNotFoundError('timeline: 该角色/群组尚无时间线备份库');
        }
        const existing = db.get('SELECT * FROM branches WHERE id = ?', opts.branchId);
        if (!existing) {
            throw createTimelineNotFoundError(`timeline: 找不到指定的分支 (${opts.branchId})`);
        }
        const hasNewName = typeof opts.name === 'string' && opts.name.trim().length > 0;
        const nextName = hasNewName ? opts.name.trim().slice(0, 120) : existing.name;
        const nextIsAuto = hasNewName ? 0 : existing.is_auto;
        const nextArchived = typeof opts.isArchived === 'boolean' ? (opts.isArchived ? 1 : 0) : existing.is_archived;

        db.run(
            'UPDATE branches SET name = ?, is_auto = ?, is_archived = ?, updated_at = ? WHERE id = ?',
            nextName,
            nextIsAuto,
            nextArchived,
            Date.now(),
            existing.id,
        );
        const updated = db.get('SELECT * FROM branches WHERE id = ?', existing.id);
        return formatBranchRow(updated);
    }));
}

/**
 * 对指定角色/群组库执行分级保留与防断链 GC。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, aggressive?: boolean, maxBytes?: number, now?: number }} opts
 * @returns {Promise<object>}
 */
export async function runGc(owner, opts) {
    const ownerInfo = normalizeOwner(owner);
    const policy = await getUserPolicy(owner);
    const { familyId, dbPath } = resolveTargetDbPath(owner, opts);

    return enqueueFamilyOperation(ownerInfo.handle, familyId, () => {
        if (!fs.existsSync(dbPath)) {
            return Promise.resolve({
                removedCommits: 0,
                removedBlobs: 0,
                rebasedBlobs: 0,
                freedBytes: 0,
                beforeBytes: 0,
                afterBytes: 0,
            });
        }

        return withSafeWriteGate(ownerInfo, async () => {
            const db = await openTimelineDb(dbPath, { createIfMissing: false });
            if (!db) {
                return {
                    removedCommits: 0,
                    removedBlobs: 0,
                    rebasedBlobs: 0,
                    freedBytes: 0,
                    beforeBytes: 0,
                    afterBytes: 0,
                };
            }
            const res = runTimelineGc(db, {
                policy,
                aggressive: Boolean(opts.aggressive),
                maxBytes: opts.maxBytes || policy.maxPerCardBytes,
                now: opts.now,
            });
            // GC 清理后失效进程内旧缓存，确保下一次写入引用有效基线
            invalidateFamilySessionCache(ownerInfo.handle, familyId);
            return res;
        });
    });
}

async function exportVacuumSnapshotInternal(owner, opts) {
    const { dbPath } = resolveTargetDbPath(owner, opts);
    if (!fs.existsSync(dbPath)) {
        throw createTimelineNotFoundError('timeline: 目标时间线备份库不存在，无法导出快照');
    }
    const db = await openTimelineDb(dbPath, { createIfMissing: false });
    if (!db) {
        throw createTimelineNotFoundError('timeline: 无法打开目标时间线备份库');
    }
    vacuumIntoFile(db, opts.destPath);
}

/**
 * 使用 `VACUUM INTO` 导出单文件一致性 SQLite 快照，用于外部 NAS/WebDAV/S3 同步。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, destPath: string }} opts
 * @returns {Promise<void>}
 */
export async function exportVacuumSnapshot(owner, opts) {
    const ownerInfo = normalizeOwner(owner);
    const { familyId } = resolveTargetDbPath(owner, opts);
    return enqueueFamilyOperation(ownerInfo.handle, familyId, () => exportVacuumSnapshotInternal(owner, opts));
}

function formatExportDbTimestamp(date = new Date()) {
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    const hh = String(date.getHours()).padStart(2, '0');
    const min = String(date.getMinutes()).padStart(2, '0');
    const ss = String(date.getSeconds()).padStart(2, '0');
    return `${yyyy}${mm}${dd}-${hh}${min}${ss}`;
}

/**
 * 通过 `VACUUM INTO` 生成临时热备一致性 SQLite 快照并读取为 Buffer 返回，随后清理临时文件。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string }} opts
 * @returns {Promise<{ filename: string, buffer: Buffer }>}
 */
export async function exportTimelineDbBuffer(owner, opts) {
    const ownerInfo = normalizeOwner(owner);
    const { familyId } = resolveTargetDbPath(owner, opts);
    const tempFile = path.join(os.tmpdir(), `luker-tl-export-${process.pid}-${crypto.randomUUID()}.sqlite`);

    try {
        await enqueueFamilyOperation(ownerInfo.handle, familyId, () => exportVacuumSnapshotInternal(owner, {
            isGroup: Boolean(opts?.isGroup),
            familyKey: opts?.familyKey,
            destPath: tempFile,
        }));
        const buffer = await fs.promises.readFile(tempFile);
        const safeName = sanitize(String(opts?.familyKey || 'timeline')).replace(/\s+/g, '_') || 'timeline';
        const filename = `timeline-${safeName}-${formatExportDbTimestamp()}.sqlite`;
        return { filename, buffer };
    } finally {
        await fs.promises.rm(tempFile, { force: true }).catch(() => {});
    }
}

/**
 * 通过 `VACUUM INTO` 生成热备一致性 SQLite 快照并返回只读流与幂等清理函数（消除大库整块读入堆内存）。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string }} opts
 * @returns {Promise<{ filename: string, sizeBytes: number, stream: fs.ReadStream, cleanup: () => Promise<void> }>}
 */
export async function openTimelineDbExportStream(owner, opts) {
    const ownerInfo = normalizeOwner(owner);
    const { familyId } = resolveTargetDbPath(owner, opts);
    const tempFile = path.join(os.tmpdir(), `luker-tl-export-${process.pid}-${crypto.randomUUID()}.sqlite`);

    try {
        await enqueueFamilyOperation(ownerInfo.handle, familyId, () => exportVacuumSnapshotInternal(owner, {
            isGroup: Boolean(opts?.isGroup),
            familyKey: opts?.familyKey,
            destPath: tempFile,
        }));
        const stat = await fs.promises.stat(tempFile);
        const safeName = sanitize(String(opts?.familyKey || 'timeline')).replace(/\s+/g, '_') || 'timeline';
        const filename = `timeline-${safeName}-${formatExportDbTimestamp()}.sqlite`;
        const stream = fs.createReadStream(tempFile);
        let cleaned = false;
        const cleanup = async () => {
            if (cleaned) return;
            cleaned = true;
            if (!stream.destroyed) {
                stream.destroy();
            }
            await fs.promises.rm(tempFile, { force: true }).catch(() => {});
        };
        return { filename, sizeBytes: stat.size, stream, cleanup };
    } catch (err) {
        await fs.promises.rm(tempFile, { force: true }).catch(() => {});
        throw err;
    }
}

/**
 * 内部实现：删除或软删除目标时间线库（默认软删移入 `_trash/<file>.<ts>.sqlite` 保命）。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, softDelete?: boolean }} opts
 * @returns {Promise<{ movedTo?: string, deleted: boolean }>}
 */
async function deleteTargetTimelineInternal(owner, opts) {
    const ownerInfo = normalizeOwner(owner);
    const { familyId, dbPath } = resolveTargetDbPath(owner, opts);
    const softDelete = opts.softDelete !== false;

    return withSafeWriteGate(ownerInfo, async () => {
        invalidateFamilySessionCache(ownerInfo.handle, familyId);
        closeTimelineDb(dbPath, { checkpoint: true });

        if (!fs.existsSync(dbPath)) {
            return { deleted: false };
        }

        const cleanWalShm = () => {
            for (const suffix of ['-wal', '-shm']) {
                if (fs.existsSync(`${dbPath}${suffix}`)) {
                    try {
                        fs.unlinkSync(`${dbPath}${suffix}`);
                    } catch {
                        // 忽略
                    }
                }
            }
        };

        if (softDelete) {
            const trashDir = getTimelineTrashDir(owner);
            fs.mkdirSync(trashDir, { recursive: true });
            const dest = resolveTrashDbPath(owner, dbPath, Date.now());
            fs.renameSync(dbPath, dest);
            cleanWalShm();
            return { movedTo: dest, deleted: true };
        }

        fs.unlinkSync(dbPath);
        cleanWalShm();
        return { deleted: true };
    });
}

/**
 * 删除或软删除目标角色/群组的时间线数据库。
 * @param {object} owner
 * @param {{ isGroup?: boolean, familyKey: string, softDelete?: boolean }} opts
 * @returns {Promise<{ movedTo?: string, deleted: boolean }>}
 */
export async function deleteTargetTimeline(owner, opts) {
    const ownerInfo = normalizeOwner(owner);
    const { familyId } = resolveTargetDbPath(owner, opts);
    return enqueueFamilyOperation(ownerInfo.handle, familyId, () => deleteTargetTimelineInternal(owner, opts));
}

/**
 * 重置全部运行时内存状态并关闭所有数据库连接（仅供单元测试隔离调用）。
 */
export function resetTimelineRuntimeStateForTests() {
    closeAllTimelineDbs();
    clearAllSessionCaches();
    clearAllPendingRegens();
    resetPolicyRuntimeState();
    taskQueues.clear();
    lastAutoGcMap.clear();
}

export {
    cleanStoryExcerpt,
    closeAllTimelineDbs,
    getUserPolicy,
    isTimelineBackupActive,
    preloadUserPolicy,
    updateUserPolicy,
};
