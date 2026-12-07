/* eslint-disable jest/expect-expect */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from '@jest/globals';

import {
    BLOB_KIND_FLOOR_LIST,
    CODEC_GZIP,
    CODEC_ZSTD,
    CODEC_ZSTD_DICT,
    MAX_DELTA_DEPTH,
    setCodecCapabilitiesForTests,
} from '../src/chats/timeline/codec.js';
import { getLoadedDriverKind, openTimelineDb } from '../src/chats/timeline/driver.js';
import {
    closeAllTimelineDbs,
    createManualCheckpoint,
    deleteTargetTimeline,
    diffCommits,
    exportVacuumSnapshot,
    flushTimelineQueue,
    getCommitDetail,
    getOverview,
    getTargetStatus,
    getTimelineGraph,
    getUserPolicy,
    isTimelineBackupActive,
    preloadUserPolicy,
    reconstructCommit,
    renameBranch,
    resetTimelineRuntimeStateForTests,
    runGc,
    scheduleTimelineSnapshot,
    setTargetBackupEnabled,
    updateCommitMeta,
    updateUserPolicy,
} from '../src/chats/timeline/index.js';
import { makeFamilyId, resolveTargetDbPath, safeKey } from '../src/chats/timeline/paths.js';
import { recordTargetFailure } from '../src/chats/timeline/policy.js';

let tmpRoot = '';
let owner = null;

function createTempOwner() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-tl-test-'));
    return {
        handle: 'test-user',
        directories: {
            root: dir,
        },
    };
}

function makeLargeStatePayload(seed, extraNote = '') {
    const rows = {};
    for (let i = 0; i < 180; i++) {
        rows[`npc_${i}`] = {
            id: i,
            name: `角色_${i}`,
            hp: 100 - (i % 17),
            location: '翡翠城主广场南侧喷泉旁',
            inventory: ['铁剑', '生命药水', '旧羊皮卷', '通行证'],
            memo: `长期记忆基线段落_${i}_用于测试字典差分压缩与去重表现`,
        };
    }
    rows.dynamic = { seed, extraNote };
    return rows;
}

function makeBaseHeader(integrity = 'int-1', extraMeta = {}) {
    return {
        user_name: '旅行者',
        character_name: '艾莉丝',
        chat_metadata: {
            integrity,
            note_prompt: '保持角色口吻',
            ...extraMeta,
        },
    };
}

function makeMsg(index, text, opts = {}) {
    const isUser = opts.is_user ?? (index % 2 === 0);
    const msg = {
        name: isUser ? '旅行者' : '艾莉丝',
        is_user: isUser,
        is_system: false,
        send_date: `2026-12-07 15:${String(index % 60).padStart(2, '0')}`,
        mes: text,
        ...opts,
    };
    return msg;
}

beforeEach(() => {
    resetTimelineRuntimeStateForTests();
    setCodecCapabilitiesForTests(null);
    owner = createTempOwner();
    tmpRoot = owner.directories.root;
});

afterEach(() => {
    resetTimelineRuntimeStateForTests();
    setCodecCapabilitiesForTests(null);
    if (tmpRoot && fs.existsSync(tmpRoot)) {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

describe('chat-timeline engine: 路径安全、驱动 PRAGMA 与策略开关', () => {
    it('safeKey 与路径解析防御路径穿越并区分单聊/群聊分库', () => {
        const malicious = '../../etc/passwd\0bad';
        const cleaned = safeKey(malicious);
        assert.ok(!cleaned.includes('..'));
        assert.ok(!cleaned.includes('/'));
        assert.ok(!cleaned.includes('\0'));

        const charRes = resolveTargetDbPath(owner, { isGroup: false, familyKey: '角色/卡:Alice' });
        const groupRes = resolveTargetDbPath(owner, { isGroup: true, familyKey: 'grp-10086' });
        assert.ok(charRes.familyId.startsWith('char_'));
        assert.ok(groupRes.familyId.startsWith('group_'));
        assert.ok(charRes.dbPath.startsWith(path.join(tmpRoot, 'timeline-backups') + path.sep));
        assert.ok(groupRes.dbPath.startsWith(path.join(tmpRoot, 'timeline-backups') + path.sep));
    });

    it('SQLite 驱动优先加载 node:sqlite 且正确配置 WAL / INCREMENTAL / FK', async () => {
        const { dbPath } = resolveTargetDbPath(owner, { isGroup: false, familyKey: 'Alice' });
        const db = await openTimelineDb(dbPath, {
            createIfMissing: true,
            familyMeta: { familyId: 'char_Alice', isGroup: false, familyKey: 'Alice' },
        });
        assert.equal(getLoadedDriverKind(), 'node:sqlite');
        assert.equal(db.get('PRAGMA journal_mode;').journal_mode.toLowerCase(), 'wal');
        assert.equal(db.get('PRAGMA auto_vacuum;').auto_vacuum, 2); // 2 === INCREMENTAL
        assert.equal(db.get('PRAGMA foreign_keys;').foreign_keys, 1);
    });

    it('按卡开关支持纯内存 O(1) 查询与策略持久化', async () => {
        assert.equal(isTimelineBackupActive(owner.handle, { isGroup: false, familyKey: 'Alice' }), false);

        const defaultPolicy = await getUserPolicy(owner);
        assert.equal(defaultPolicy.defaultMode, 'whitelist');
        assert.equal(defaultPolicy.branchDisplayMode, 'smart');
        assert.equal(isTimelineBackupActive(owner.handle, { isGroup: false, familyKey: 'Alice' }), false);

        const toggled = await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'Alice', enabled: true });
        assert.equal(toggled.status.enabled, true);
        assert.equal(isTimelineBackupActive(owner.handle, { isGroup: false, familyKey: 'Alice' }), true);
        assert.equal(isTimelineBackupActive(owner.handle, { isGroup: false, familyKey: 'Bob' }), false);

        // 模拟重启后清空缓存重新预热
        resetTimelineRuntimeStateForTests();
        assert.equal(isTimelineBackupActive(owner.handle, { isGroup: false, familyKey: 'Alice' }), false);
        await preloadUserPolicy(owner);
        assert.equal(isTimelineBackupActive(owner.handle, { isGroup: false, familyKey: 'Alice' }), true);

        await updateUserPolicy(owner, { defaultMode: 'blacklist', charOverrides: { Bob: false } });
        assert.equal(isTimelineBackupActive(owner.handle, { isGroup: false, familyKey: 'Charlie' }), true);
        assert.equal(isTimelineBackupActive(owner.handle, { isGroup: false, familyKey: 'Bob' }), false);
    });
});

describe('chat-timeline engine: 两级 Key-CAS、楼层拆分、Zstd 字典差分与无损重构', () => {
    it('100% 无损还原 mes===swipes[swipe_id]、空串与缺失 mes、两级 LWB_SNAP 与大状态 Zstd 字典差分', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'Alice', enabled: true });

        // 构造 > 256 KB 且包含多个二级键的 LWB_SNAP
        const lwbSnap = {};
        for (let k = 0; k < 12; k++) {
            lwbSnap[`floor_${k}`] = makeLargeStatePayload(k, `快照楼层_${k}`);
        }
        assert.ok(Buffer.byteLength(JSON.stringify(lwbSnap), 'utf8') > 256 * 1024);

        const header1 = makeBaseHeader('int-v1', { LWB_SNAP: lwbSnap });
        const body1 = [
            makeMsg(0, '', { is_user: true }), // 显式空字符串 mes === ''
            (() => {
                // 刻意不含 mes 字段，验证 undefined 与 '' 区分
                const m = makeMsg(1, '占位', { is_user: false });
                delete m.mes;
                return m;
            })(),
            makeMsg(2, '回复版本 B', {
                is_user: false,
                swipes: ['回复版本 A', '回复版本 B'],
                swipe_id: 1,
                swipe_info: [{ gen_started: 't1' }, { gen_started: 't2', extra: { tokens: 42 } }],
                variables: [{ hp: 100 }, { hp: 90 }],
                TavernDB_ACU_IsolatedData: makeLargeStatePayload(1, '第 1 版表格状态'),
            }),
        ];

        const sidecars1 = {
            memory_graph: { version: 1, nodes: ['酒馆', '精灵'], edges: 1 },
            orchestrator: { lastRound: 2 },
        };

        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'Alice',
            chatName: 'chat-main',
            header: header1,
            body: body1,
            integrity: 'int-v1',
            sidecars: sidecars1,
            opReason: 'ai_reply',
        });
        await flushTimelineQueue(owner.handle);

        // 连续演化 10 次大状态字段，验证字典差分生效且 delta_depth 硬上限 <= 8
        let curBody = body1;
        for (let step = 2; step <= 11; step++) {
            const nextMsg2 = {
                ...curBody[2],
                TavernDB_ACU_IsolatedData: makeLargeStatePayload(step, `第 ${step} 版微调状态`),
            };
            curBody = [curBody[0], curBody[1], nextMsg2];
            scheduleTimelineSnapshot(owner, {
                kind: 'patch',
                isGroup: false,
                familyKey: 'Alice',
                chatName: 'chat-main',
                header: makeBaseHeader(`int-v${step}`, { LWB_SNAP: lwbSnap }),
                body: curBody,
                integrity: `int-v${step}`,
                mutationHint: { kind: 'patch', changedIndices: [2], changedMetaKeys: [] },
                opReason: 'state_update',
            });
        }
        await flushTimelineQueue(owner.handle);

        // 核实 DB 内确实生成了二级 Key-CAS、Zstd 字典差分且链深 <= 8
        const { dbPath } = resolveTargetDbPath(owner, { isGroup: false, familyKey: 'Alice' });
        const db = await openTimelineDb(dbPath, { createIfMissing: false });
        const dictBlobs = db.all('SELECT hash, codec, base_hash, delta_depth, raw_size, comp_size FROM blobs WHERE codec = ?', CODEC_ZSTD_DICT);
        assert.ok(dictBlobs.length >= 1, '大状态连续演进应命中原生 Zstd 字典差分');
        for (const b of dictBlobs) {
            assert.ok(b.delta_depth >= 1 && b.delta_depth <= MAX_DELTA_DEPTH, `delta_depth 越界: ${b.delta_depth}`);
            assert.ok(b.comp_size < b.raw_size * 0.1, '字典差分压缩体积应远小于原文');
        }

        // 检查第一版与最后一版均可 100% 无损重构
        const graph = await getTimelineGraph(owner, {
            isGroup: false,
            familyKey: 'Alice',
            includeStateUpdates: true,
        });
        assert.ok(graph.commits.length >= 2);
        const firstCommitId = graph.commits[0].id;
        const lastCommitId = graph.commits[graph.commits.length - 1].id;

        const restoredFirst = await reconstructCommit(owner, { isGroup: false, familyKey: 'Alice', commitId: firstCommitId });
        assert.deepEqual(restoredFirst.header, header1);
        assert.equal(restoredFirst.body[0].mes, '');
        assert.equal(Object.prototype.hasOwnProperty.call(restoredFirst.body[1], 'mes'), false);
        assert.deepEqual(restoredFirst.body[2], body1[2]);
        assert.deepEqual(restoredFirst.sidecars, sidecars1);

        const restoredLast = await reconstructCommit(owner, { isGroup: false, familyKey: 'Alice', commitId: lastCommitId });
        assert.deepEqual(restoredLast.body[2].TavernDB_ACU_IsolatedData, curBody[2].TavernDB_ACU_IsolatedData);
        assert.equal(restoredLast.header.chat_metadata.integrity, 'int-v11');
        assert.deepEqual(restoredLast.sidecars, sidecars1);
    });

    it('压缩能力降级（普通 Zstd 与 Gzip）往返 100% 无损', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'FallbackChar', enabled: true });

        // 1. 关闭字典能力 -> 降级普通 Zstd
        setCodecCapabilitiesForTests({ hasZstd: true, hasZstdDict: false });
        const bodyA = [makeMsg(0, 'A'.repeat(2000), { TavernDB_ACU_IsolatedData: makeLargeStatePayload(1) })];
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'FallbackChar',
            chatName: 'c1',
            header: makeBaseHeader('i1'),
            body: bodyA,
            integrity: 'i1',
        });
        await flushTimelineQueue(owner.handle);

        // 2. 完全关闭 Zstd -> 降级 Gzip
        setCodecCapabilitiesForTests({ hasZstd: false, hasZstdDict: false });
        const bodyB = [...bodyA, makeMsg(1, 'B'.repeat(2000), { is_user: false })];
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'FallbackChar',
            chatName: 'c1',
            header: makeBaseHeader('i2'),
            body: bodyB,
            integrity: 'i2',
            mutationHint: { kind: 'append', startIndex: 1 },
        });
        await flushTimelineQueue(owner.handle);

        const { dbPath } = resolveTargetDbPath(owner, { isGroup: false, familyKey: 'FallbackChar' });
        const db = await openTimelineDb(dbPath, { createIfMissing: false });
        const codecs = new Set(db.all('SELECT DISTINCT codec FROM blobs').map((r) => r.codec));
        assert.ok(codecs.has(CODEC_ZSTD), '应包含普通 Zstd blob');
        assert.ok(codecs.has(CODEC_GZIP), '应包含 Gzip 降级 blob');

        const graph = await getTimelineGraph(owner, { isGroup: false, familyKey: 'FallbackChar' });
        const latest = await reconstructCommit(owner, {
            isGroup: false,
            familyKey: 'FallbackChar',
            commitId: graph.commits[graph.commits.length - 1].id,
        });
        assert.deepEqual(latest.body, bodyB);
    });
});

describe('chat-timeline engine: 双层 DAG 分支语义、Regen 配对、Swipe 簇与家族树归并', () => {
    it('Regenerate（含 opTurnId 与无头时间窗降级）立即生成可见兄弟分支 Regen #N 且不丢旧回复', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'Story', enabled: true });

        const m0 = makeMsg(0, '你好，开启冒险', { is_user: true });
        const m1v1 = makeMsg(1, '第一版 AI 回复：前往森林', { is_user: false });
        const m1v2 = makeMsg(1, '第二版 AI 回复：前往雪山', { is_user: false });
        const m1v3 = makeMsg(1, '第三版 AI 回复：前往海港', { is_user: false });

        // 初始 2 楼
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'Story',
            chatName: 'main',
            header: makeBaseHeader('i1'),
            body: [m0, m1v1],
            integrity: 'i1',
            opReason: 'ai_reply',
        });

        // 第一次 Regenerate（显式 opTurnId 配对）
        scheduleTimelineSnapshot(owner, {
            kind: 'patch',
            isGroup: false,
            familyKey: 'Story',
            chatName: 'main',
            header: makeBaseHeader('i2'),
            body: [m0],
            integrity: 'i2',
            opReason: 'regen_remove',
            opTurnId: 'turn-101',
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'Story',
            chatName: 'main',
            header: makeBaseHeader('i3'),
            body: [m0, m1v2],
            integrity: 'i3',
            opReason: 'regen_reply',
            opTurnId: 'turn-101',
        });

        // 第二次 Regenerate（模拟无头/ws_server_persisted 降级配对，无 opReason/opTurnId）
        scheduleTimelineSnapshot(owner, {
            kind: 'patch',
            isGroup: false,
            familyKey: 'Story',
            chatName: 'main',
            header: makeBaseHeader('i4'),
            body: [m0],
            integrity: 'i4',
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'Story',
            chatName: 'main',
            header: makeBaseHeader('i5'),
            body: [m0, m1v3],
            integrity: 'i5',
            opReason: 'ws_server_persisted',
        });
        await flushTimelineQueue(owner.handle);

        const smartGraph = await getTimelineGraph(owner, { isGroup: false, familyKey: 'Story', mode: 'smart' });
        const regenBranches = smartGraph.branches.filter((b) => b.branchKind === 'regen');
        assert.equal(regenBranches.length, 2, '两次 Regenerate 应立刻产生 2 条可见 Regen 兄弟分支');
        assert.ok(regenBranches.some((b) => b.name === 'Regen #1'));
        assert.ok(regenBranches.some((b) => b.name === 'Regen #2'));

        // 验证三条版本正文全部可无损重构
        const regen1 = regenBranches.find((b) => b.name === 'Regen #1');
        const regen2 = regenBranches.find((b) => b.name === 'Regen #2');
        const mainBranch = smartGraph.branches.find((b) => b.branchKind === 'main');

        const r1 = await reconstructCommit(owner, { isGroup: false, familyKey: 'Story', commitId: regen1.headCommitId });
        const r2 = await reconstructCommit(owner, { isGroup: false, familyKey: 'Story', commitId: regen2.headCommitId });
        const rMain = await reconstructCommit(owner, { isGroup: false, familyKey: 'Story', commitId: mainBranch.headCommitId });
        assert.equal(r1.body[1].mes, '第一版 AI 回复：前往森林');
        assert.equal(r2.body[1].mes, '第二版 AI 回复：前往雪山');
        assert.equal(rMain.body[1].mes, '第三版 AI 回复：前往海港');

        // compact 模式下，未继续推进的单叶 Regen 应被聚入 swipeClusters
        const compactGraph = await getTimelineGraph(owner, { isGroup: false, familyKey: 'Story', mode: 'compact' });
        assert.equal(compactGraph.branches.filter((b) => b.branchKind === 'regen').length, 0);
        assert.ok(compactGraph.swipeClusters.length >= 1);
    });

    it('末楼 Swipe 聚类、切旧 Swipe 续聊惰性分叉、截断封存与手动 Branch 家族树归并', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'Hero', enabled: true });

        const f0 = makeMsg(0, '开场', { is_user: true });
        const f1s0 = makeMsg(1, '路线 A 回答', { is_user: false, swipes: ['路线 A 回答'], swipe_id: 0 });
        const f1s1 = makeMsg(1, '路线 B 回答', { is_user: false, swipes: ['路线 A 回答', '路线 B 回答'], swipe_id: 1 });
        const f1s2 = makeMsg(1, '路线 C 回答', { is_user: false, swipes: ['路线 A 回答', '路线 B 回答', '路线 C 回答'], swipe_id: 2 });

        // 1. 初始与连续末楼 swipe（含 auto_swipe）
        scheduleTimelineSnapshot(owner, { kind: 'save', isGroup: false, familyKey: 'Hero', chatName: 'hero-main', header: makeBaseHeader('h1'), body: [f0, f1s0], integrity: 'h1' });
        scheduleTimelineSnapshot(owner, { kind: 'patch', isGroup: false, familyKey: 'Hero', chatName: 'hero-main', header: makeBaseHeader('h2'), body: [f0, f1s1], integrity: 'h2', opReason: 'swipe_new' });
        scheduleTimelineSnapshot(owner, { kind: 'patch', isGroup: false, familyKey: 'Hero', chatName: 'hero-main', header: makeBaseHeader('h3'), body: [f0, f1s2], integrity: 'h3', opReason: 'auto_swipe' });
        await flushTimelineQueue(owner.handle);

        const gSmart = await getTimelineGraph(owner, { isGroup: false, familyKey: 'Hero', mode: 'smart' });
        const gStrict = await getTimelineGraph(owner, { isGroup: false, familyKey: 'Hero', mode: 'strict' });
        assert.equal(gSmart.branches.length, 1, '末楼连续 swipe 不开新分支');
        assert.ok(gSmart.swipeClusters.length >= 1, 'smart 模式应输出 swipeClusters');
        assert.ok(gStrict.commits.length >= gSmart.commits.length, 'strict 模式展开所有 swipe 节点');

        // 2. 沿路线 C 继续往下聊到 4 楼，然后截断回 2 楼 -> 应自动封存 4 楼为「截断前 @F2」
        const f2c = makeMsg(2, '继续走路线 C', { is_user: true });
        const f3c = makeMsg(3, '路线 C 结局', { is_user: false });
        scheduleTimelineSnapshot(owner, { kind: 'append', isGroup: false, familyKey: 'Hero', chatName: 'hero-main', header: makeBaseHeader('h4'), body: [f0, f1s2, f2c, f3c], integrity: 'h4' });
        scheduleTimelineSnapshot(owner, { kind: 'patch', isGroup: false, familyKey: 'Hero', chatName: 'hero-main', header: makeBaseHeader('h5'), body: [f0, f1s2], integrity: 'h5', opReason: 'truncate' });
        await flushTimelineQueue(owner.handle);

        const gAfterCut = await getTimelineGraph(owner, { isGroup: false, familyKey: 'Hero', mode: 'smart' });
        const archivedCut = gAfterCut.branches.find((b) => b.branchKind === 'truncate_archive');
        assert.ok(archivedCut, '删楼截断必须自动封存原 4 楼完整分支');
        const cutRestored = await reconstructCommit(owner, { isGroup: false, familyKey: 'Hero', commitId: archivedCut.headCommitId });
        assert.equal(cutRestored.body.length, 4);
        assert.equal(cutRestored.body[3].mes, '路线 C 结局');

        // 3. 切回旧 swipe #0（路线 A）并继续发新 3 楼 -> 应触发惰性自动分叉 `Auto · F2 · S1`
        const f1BackToA = { ...f1s2, mes: '路线 A 回答', swipe_id: 0 };
        const f2a = makeMsg(2, '改走路线 A！', { is_user: true });
        scheduleTimelineSnapshot(owner, { kind: 'patch', isGroup: false, familyKey: 'Hero', chatName: 'hero-main', header: makeBaseHeader('h6'), body: [f0, f1BackToA], integrity: 'h6', opReason: 'swipe_switch' });
        scheduleTimelineSnapshot(owner, { kind: 'append', isGroup: false, familyKey: 'Hero', chatName: 'hero-main', header: makeBaseHeader('h7'), body: [f0, f1BackToA, f2a], integrity: 'h7', opReason: 'user_send' });
        await flushTimelineQueue(owner.handle);

        const gAfterFork = await getTimelineGraph(owner, { isGroup: false, familyKey: 'Hero', mode: 'smart' });
        const autoFork = gAfterFork.branches.find((b) => b.branchKind === 'auto_swipe_fork');
        assert.ok(autoFork, '切回旧 swipe 后继续发新楼应触发惰性自动分叉');
        assert.ok(autoFork.name.includes('F2') && autoFork.name.includes('S1'));

        // 4. 原生手动 Branch（新聊天文件名，携带 main_chat）自动归并到同一家族树
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'Hero',
            chatName: 'hero-branch-dark',
            header: makeBaseHeader('hb1', { main_chat: 'hero-main' }),
            body: [f0, f1BackToA, makeMsg(2, '黑化支线选择', { is_user: true })],
            integrity: 'hb1',
            opReason: 'branch',
        });
        await flushTimelineQueue(owner.handle);

        const gFamily = await getTimelineGraph(owner, { isGroup: false, familyKey: 'Hero', mode: 'smart' });
        const manualBranch = gFamily.branches.find((b) => b.chatName === 'hero-branch-dark');
        assert.ok(manualBranch);
        assert.ok(manualBranch.forkFromBranchId, '新手动分支应通过 main_chat + 前缀哈希自动挂接到父分支');
        assert.equal(manualBranch.forkFloor, 2);

        // 5. 测试详情分页、手动检查点、改名分支、Diff 与 Sidecar 增量更新
        const cp = await createManualCheckpoint(owner, {
            isGroup: false,
            familyKey: 'Hero',
            commitId: manualBranch.headCommitId,
            name: '黑化关键抉择',
            note: '重要存档',
        });
        assert.equal(cp.name, '黑化关键抉择');

        const renamed = await renameBranch(owner, {
            isGroup: false,
            familyKey: 'Hero',
            branchId: autoFork.id,
            name: '光明主线',
        });
        assert.equal(renamed.name, '光明主线');
        assert.equal(renamed.isAuto, false);

        const updatedMeta = await updateCommitMeta(owner, {
            isGroup: false,
            familyKey: 'Hero',
            commitId: autoFork.headCommitId,
            pinned: true,
            label: '留念',
        });
        assert.equal(updatedMeta.pinned, true);
        assert.equal(updatedMeta.label, '留念');

        // Sidecar 增量更新与删除
        scheduleTimelineSnapshot(owner, {
            kind: 'state_change',
            isGroup: false,
            familyKey: 'Hero',
            chatName: 'hero-branch-dark',
            sidecarPatch: { memory_graph: { nodes: ['黑化城堡'] }, temp_ns: { v: 1 } },
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'state_delete',
            isGroup: false,
            familyKey: 'Hero',
            chatName: 'hero-branch-dark',
            sidecarPatch: { temp_ns: null },
        });
        await flushTimelineQueue(owner.handle);

        const detail = await getCommitDetail(owner, {
            isGroup: false,
            familyKey: 'Hero',
            commitId: manualBranch.headCommitId,
            floorOffset: 0,
            floorLimit: 2,
        });
        assert.equal(detail.floorCount, 3);
        assert.equal(detail.floors.length, 2);

        const diff = await diffCommits(owner, {
            isGroup: false,
            familyKey: 'Hero',
            fromCommitId: autoFork.headCommitId,
            toCommitId: manualBranch.headCommitId,
        });
        assert.ok(diff.floorDiffs.some((d) => d.floorIndex === 2 && d.changeType === 'modified'));
    });
});

describe('chat-timeline engine: 防断链 GC、熔断降级、导出与软删除', () => {
    it('GC 清理被 delta 子 blob 依赖的旧基线时，必须先解耦重压子 blob 保证 100% 不损坏', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'GcHero', enabled: true });

        const oldTs = Date.now() - 40 * 24 * 60 * 60 * 1000; // 40 天前（落入温/冷区）
        const baseMsg = makeMsg(0, '固定剧情', {
            is_user: false,
            TavernDB_ACU_IsolatedData: makeLargeStatePayload(1, '基线 v1'),
        });

        // Commit 1（基线 blob0，将作为未置顶 edit_autosave 被 GC 删除）
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'GcHero',
            chatName: 'gc-chat',
            header: makeBaseHeader('g1'),
            body: [baseMsg],
            integrity: 'g1',
            opReason: 'edit_autosave',
            timestamp: oldTs,
        });
        // Commit 2（依赖 blob0 的差分 blob1，同样为未置顶 edit_autosave）
        const msgV2 = { ...baseMsg, TavernDB_ACU_IsolatedData: makeLargeStatePayload(2, '中间态 v2') };
        scheduleTimelineSnapshot(owner, {
            kind: 'patch',
            isGroup: false,
            familyKey: 'GcHero',
            chatName: 'gc-chat',
            header: makeBaseHeader('g2'),
            body: [msgV2],
            integrity: 'g2',
            opReason: 'edit_autosave',
            timestamp: oldTs + 1000,
        });
        // Commit 3（依赖 blob1 的差分 blob2，设为 pinned = true 永久存活！）
        const msgV3 = { ...baseMsg, TavernDB_ACU_IsolatedData: makeLargeStatePayload(3, '最终存活版 v3') };
        scheduleTimelineSnapshot(owner, {
            kind: 'patch',
            isGroup: false,
            familyKey: 'GcHero',
            chatName: 'gc-chat',
            header: makeBaseHeader('g3'),
            body: [msgV3],
            integrity: 'g3',
            pinned: true,
            label: '永久保留点',
            timestamp: oldTs + 2000,
        });
        await flushTimelineQueue(owner.handle);

        const gBefore = await getTimelineGraph(owner, {
            isGroup: false,
            familyKey: 'GcHero',
            includeAutosave: true,
            includeStateUpdates: true,
        });
        const pinnedCommit = gBefore.commits.find((c) => c.pinned);
        assert.ok(pinnedCommit);

        // 执行激进 GC：删除未置顶的 Commit 1 / 2，并测试防断链解耦重压
        const gcRes = await runGc(owner, {
            isGroup: false,
            familyKey: 'GcHero',
            aggressive: true,
        });
        assert.ok(gcRes.removedCommits >= 2, `应清理旧草稿 commit，实际: ${gcRes.removedCommits}`);
        assert.ok(gcRes.removedBlobs >= 1, '应清理孤立旧 blob');
        assert.ok(gcRes.rebasedBlobs >= 1, '依赖已删基线的存活子 blob 必须先解耦重压为独立基线');

        // 确认 pinnedCommit 的大状态字段 100% 无损还原且无任何断链报错
        const restored = await reconstructCommit(owner, {
            isGroup: false,
            familyKey: 'GcHero',
            commitId: pinnedCommit.id,
        });
        assert.deepEqual(restored.body[0].TavernDB_ACU_IsolatedData, msgV3.TavernDB_ACU_IsolatedData);
    });

    it('连续 3 次失败触发 10 分钟熔断并退回原生备份兜底，且永不抛异常', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'Flaky', enabled: true });
        const familyId = makeFamilyId({ isGroup: false, familyKey: 'Flaky' });

        assert.equal(isTimelineBackupActive(owner.handle, { isGroup: false, familyKey: 'Flaky' }), true);
        recordTargetFailure(owner.handle, familyId, new Error('disk full 1'));
        recordTargetFailure(owner.handle, familyId, new Error('disk full 2'));
        assert.equal(isTimelineBackupActive(owner.handle, { isGroup: false, familyKey: 'Flaky' }), true);

        recordTargetFailure(owner.handle, familyId, new Error('disk full 3'));
        assert.equal(isTimelineBackupActive(owner.handle, { isGroup: false, familyKey: 'Flaky' }), false);

        const status = await getTargetStatus(owner, { isGroup: false, familyKey: 'Flaky' });
        assert.equal(status.health.circuitOpen, true);
        assert.equal(status.fallbackToNative, true);

        // 传入非法事件也必须吞掉不抛异常
        assert.doesNotThrow(() => {
            scheduleTimelineSnapshot(null, null);
        });
    });

    it('支持 VACUUM INTO 导出、聊天重命名、删聊保护快照、角色软删至 _trash/ 与总览统计', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'ExportMe', enabled: true });

        const body = [makeMsg(0, '需要导出的内容', { is_user: true })];
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'ExportMe',
            chatName: 'old-name',
            header: makeBaseHeader('e1'),
            body,
            integrity: 'e1',
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'rename',
            isGroup: false,
            familyKey: 'ExportMe',
            oldChatName: 'old-name',
            chatName: 'new-name',
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'delete',
            isGroup: false,
            familyKey: 'ExportMe',
            chatName: 'new-name',
            header: makeBaseHeader('e1'),
            body,
            integrity: 'e1',
            pinned: true,
        });
        await flushTimelineQueue(owner.handle);

        const graph = await getTimelineGraph(owner, { isGroup: false, familyKey: 'ExportMe', chatName: 'new-name' });
        assert.ok(graph.commits.length >= 1);
        assert.ok(graph.commits.some((c) => c.pinned && c.opKind === 'delete'));

        const overview = await getOverview(owner);
        assert.ok(overview.totalBytes > 0);
        assert.equal(overview.targets.length, 1);

        const exportDest = path.join(tmpRoot, 'exported-snapshot.sqlite');
        await exportVacuumSnapshot(owner, { isGroup: false, familyKey: 'ExportMe', destPath: exportDest });
        assert.ok(fs.existsSync(exportDest) && fs.statSync(exportDest).size > 0);

        const delRes = await deleteTargetTimeline(owner, { isGroup: false, familyKey: 'ExportMe', softDelete: true });
        assert.equal(delRes.deleted, true);
        assert.ok(delRes.movedTo && fs.existsSync(delRes.movedTo));
        assert.ok(delRes.movedTo.includes('_trash'));

        closeAllTimelineDbs();
    });

    it('300 楼增量 append/patch 快路径毫秒级完成，且支持 char_rename 与 char_delete 软删生命周期', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'LongChar', enabled: true });

        const body300 = [];
        for (let i = 0; i < 300; i++) {
            body300.push(makeMsg(i, `第 ${i} 楼对话内容：我们在长廊继续探索线索。`, { is_user: i % 2 === 0 }));
        }
        const header = makeBaseHeader('l1');
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'LongChar',
            chatName: 'long-chat',
            header,
            body: body300,
            integrity: 'l1',
        });
        await flushTimelineQueue(owner.handle);

        const body301 = [...body300, makeMsg(300, '第 300 楼追加回复', { is_user: false })];
        const t0 = performance.now();
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'LongChar',
            chatName: 'long-chat',
            header: makeBaseHeader('l2'),
            body: body301,
            integrity: 'l2',
            mutationHint: { kind: 'append', startIndex: 300 },
        });
        await flushTimelineQueue(owner.handle);
        const appendMs = performance.now() - t0;
        assert.ok(appendMs < 500, `增量追加耗时异常过长: ${appendMs.toFixed(2)}ms`);

        // 角色重命名迁移数据库与策略
        scheduleTimelineSnapshot(owner, {
            kind: 'char_rename',
            isGroup: false,
            familyKey: 'LongChar',
            newFamilyKey: 'LongCharRenamed',
        });
        await flushTimelineQueue(owner.handle);

        assert.equal(isTimelineBackupActive(owner.handle, { isGroup: false, familyKey: 'LongCharRenamed' }), true);
        const renamedGraph = await getTimelineGraph(owner, { isGroup: false, familyKey: 'LongCharRenamed' });
        assert.ok(renamedGraph.commits.length >= 2);
        const last = await reconstructCommit(owner, {
            isGroup: false,
            familyKey: 'LongCharRenamed',
            commitId: renamedGraph.commits[renamedGraph.commits.length - 1].id,
        });
        assert.equal(last.body.length, 301);
        assert.equal(last.body[300].mes, '第 300 楼追加回复');

        // 角色删除默认软删进 _trash/
        scheduleTimelineSnapshot(owner, {
            kind: 'char_delete',
            isGroup: false,
            familyKey: 'LongCharRenamed',
            removeBackupOnCharDelete: false,
        });
        await flushTimelineQueue(owner.handle);
        const statusAfterDel = await getTargetStatus(owner, { isGroup: false, familyKey: 'LongCharRenamed' });
        assert.equal(statusAfterDel.dbExists, false);
        const trashFiles = fs.readdirSync(path.join(tmpRoot, 'timeline-backups', '_trash'));
        assert.ok(trashFiles.some((f) => f.includes('LongCharRenamed') && f.endsWith('.sqlite')));
    });

    it('floor_list 字典差分消除写放大、兼容 mutationHint.type 且 GC 清理旧基线后防断链无损还原', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'FloorListDelta', enabled: true });

        const oldTs = Date.now() - 40 * 24 * 60 * 60 * 1000;
        const body100 = [];
        for (let i = 0; i < 100; i++) {
            body100.push(makeMsg(i, `第 ${i} 楼内容：用于撑大 floor_list 清单超过 16KB 触发字典差分`, { is_user: i % 2 === 0 }));
        }

        // 基线提交（edit_autosave 方便后续激进 GC 清理）
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'FloorListDelta',
            chatName: 'delta-chat',
            header: makeBaseHeader('fl-0'),
            body: body100,
            integrity: 'fl-0',
            opReason: 'edit_autosave',
            timestamp: oldTs,
        });

        // 连续 3 轮追加，刻意混用旧字段 mutationHint.type 与新字段 kind 验证兜底兼容
        const body101 = [...body100, makeMsg(100, '追加楼层 100', { is_user: true })];
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'FloorListDelta',
            chatName: 'delta-chat',
            header: makeBaseHeader('fl-1'),
            body: body101,
            integrity: 'fl-1',
            mutationHint: { type: 'append', startIndex: 100 },
            opReason: 'edit_autosave',
            timestamp: oldTs + 1000,
        });

        const body102 = [...body101, makeMsg(101, '追加楼层 101', { is_user: false })];
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'FloorListDelta',
            chatName: 'delta-chat',
            header: makeBaseHeader('fl-2'),
            body: body102,
            integrity: 'fl-2',
            mutationHint: { kind: 'append', startIndex: 101 },
            pinned: true,
            label: '保留最终态',
            timestamp: oldTs + 2000,
        });
        await flushTimelineQueue(owner.handle);

        // 验证 floor_list 确实命中了 CODEC_ZSTD_DICT 且体积显著压缩
        const { dbPath } = resolveTargetDbPath(owner, { isGroup: false, familyKey: 'FloorListDelta' });
        const db = await openTimelineDb(dbPath, { createIfMissing: false });
        const floorListDictBlobs = db.all(
            'SELECT hash, raw_size, comp_size, base_hash, delta_depth FROM blobs WHERE kind = ? AND codec = ?',
            BLOB_KIND_FLOOR_LIST,
            CODEC_ZSTD_DICT,
        );
        assert.ok(floorListDictBlobs.length >= 1, '超过 16KB 的 floor_list 连续追加应命中 Zstd 字典差分');
        for (const row of floorListDictBlobs) {
            assert.ok(row.comp_size < row.raw_size * 0.15, `floor_list 字典差分压缩率不达标: ${row.comp_size}/${row.raw_size}`);
            assert.ok(row.delta_depth >= 1 && row.delta_depth <= MAX_DELTA_DEPTH);
        }

        // 激进 GC 删除旧基线 commit，验证 floor_list 子 blob 被解耦重压且最终 commit 100% 无损还原
        const gcRes = await runGc(owner, { isGroup: false, familyKey: 'FloorListDelta', aggressive: true });
        assert.ok(gcRes.removedCommits >= 2);
        assert.ok(gcRes.rebasedBlobs >= 1, '存活 floor_list 差分 blob 应被防断链重压');

        const graph = await getTimelineGraph(owner, { isGroup: false, familyKey: 'FloorListDelta' });
        const pinned = graph.commits.find((c) => c.pinned);
        assert.ok(pinned);
        const restored = await reconstructCommit(owner, { isGroup: false, familyKey: 'FloorListDelta', commitId: pinned.id });
        assert.deepEqual(restored.body, body102);
    });

    it('支持 changedMetaSubKeys 直跳未变二级键与 event.sidecars 显式传入跳过 sidecarLoader', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'SubKeyChar', enabled: true });

        // 构造含 20 个二级键的 >256KB LWB_SNAP
        const snap = {};
        for (let i = 0; i < 20; i++) {
            snap[`f_${i}`] = makeLargeStatePayload(i, `二级快照_${i}`);
        }
        const body = [makeMsg(0, '对话正文', { is_user: true })];

        // 首次冷写入（带显式 sidecars，验证 sidecarLoader 绝不被调用）
        let loaderCalls = 0;
        const trapLoader = async () => {
            loaderCalls += 1;
            throw new Error('显式传入 event.sidecars 时不应调用 sidecarLoader');
        };
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'SubKeyChar',
            chatName: 'sub-chat',
            header: makeBaseHeader('s1', { LWB_SNAP: snap }),
            body,
            integrity: 's1',
            sidecars: { memory_graph: { version: 1, nodes: ['酒馆'] } },
            sidecarLoader: trapLoader,
        });
        await flushTimelineQueue(owner.handle);
        assert.equal(loaderCalls, 0);

        // 1. 进程内同引用对象新增 f_20（命中 WeakMap 引用复用）
        const snapV2 = { ...snap, f_20: makeLargeStatePayload(20, '新增二级键_20') };
        scheduleTimelineSnapshot(owner, {
            kind: 'meta',
            isGroup: false,
            familyKey: 'SubKeyChar',
            chatName: 'sub-chat',
            header: makeBaseHeader('s2', { LWB_SNAP: snapV2 }),
            body,
            integrity: 's2',
            mutationHint: { kind: 'meta', changedMetaKeys: ['LWB_SNAP'] },
            sidecars: { memory_graph: { version: 2, nodes: ['酒馆', '铁匠铺'] } },
            sidecarLoader: trapLoader,
        });
        await flushTimelineQueue(owner.handle);
        assert.equal(loaderCalls, 0);

        // 2. 模拟 HTTP JSON.parse 全新对象引用 + changedMetaSubKeys 精准跳过旧键，并显式传空 sidecars: {} 清空
        const snapV3 = JSON.parse(JSON.stringify(snapV2));
        snapV3.f_21 = makeLargeStatePayload(21, 'HTTP 新增二级键_21');
        scheduleTimelineSnapshot(owner, {
            kind: 'meta',
            isGroup: false,
            familyKey: 'SubKeyChar',
            chatName: 'sub-chat',
            header: makeBaseHeader('s3', { LWB_SNAP: snapV3 }),
            body,
            integrity: 's3',
            mutationHint: {
                kind: 'meta',
                changedMetaKeys: ['LWB_SNAP'],
                changedMetaSubKeys: { LWB_SNAP: ['f_21'] },
            },
            sidecars: {},
            sidecarLoader: trapLoader,
        });
        await flushTimelineQueue(owner.handle);
        assert.equal(loaderCalls, 0);

        const graph = await getTimelineGraph(owner, {
            isGroup: false,
            familyKey: 'SubKeyChar',
            includeStateUpdates: true,
        });
        const latestCommit = graph.commits[graph.commits.length - 1];
        const restored = await reconstructCommit(owner, {
            isGroup: false,
            familyKey: 'SubKeyChar',
            commitId: latestCommit.id,
        });
        assert.deepEqual(restored.header.chat_metadata.LWB_SNAP.f_21, snapV3.f_21);
        assert.deepEqual(restored.header.chat_metadata.LWB_SNAP.f_0, snap.f_0);
        assert.deepEqual(restored.sidecars, {}, '显式传入空对象 sidecars: {} 应清空所有旧 sidecar');
    });

    it('同毫秒 timestamp 连续写入 20 组聊天，getTimelineGraph 顺序严格保持 parent->child 且末项恒为最新提交', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'SameMsChar', enabled: true });

        const fixedTs = 1765123456789;
        for (let g = 0; g < 20; g++) {
            const chatName = `same-ms-chat-${g}`;
            const m0 = makeMsg(0, `chat ${g} v1`, { is_user: true });
            const m1 = makeMsg(1, `chat ${g} v2`, { is_user: false });
            const m2 = makeMsg(2, `chat ${g} v3`, { is_user: true });

            scheduleTimelineSnapshot(owner, {
                kind: 'save',
                isGroup: false,
                familyKey: 'SameMsChar',
                chatName,
                header: makeBaseHeader(`g${g}-1`),
                body: [m0],
                integrity: `g${g}-1`,
                timestamp: fixedTs,
            });
            scheduleTimelineSnapshot(owner, {
                kind: 'append',
                isGroup: false,
                familyKey: 'SameMsChar',
                chatName,
                header: makeBaseHeader(`g${g}-2`),
                body: [m0, m1],
                integrity: `g${g}-2`,
                mutationHint: { kind: 'append', startIndex: 1 },
                timestamp: fixedTs,
            });
            scheduleTimelineSnapshot(owner, {
                kind: 'append',
                isGroup: false,
                familyKey: 'SameMsChar',
                chatName,
                header: makeBaseHeader(`g${g}-3`),
                body: [m0, m1, m2],
                integrity: `g${g}-3`,
                mutationHint: { kind: 'append', startIndex: 2 },
                timestamp: fixedTs,
            });
        }
        await flushTimelineQueue(owner.handle);

        for (let g = 0; g < 20; g++) {
            const chatName = `same-ms-chat-${g}`;
            const graph = await getTimelineGraph(owner, {
                isGroup: false,
                familyKey: 'SameMsChar',
                chatName,
            });
            assert.equal(graph.commits.length, 3, `${chatName} 应包含 3 个提交`);
            assert.equal(graph.commits[0].floorCount, 1);
            assert.equal(graph.commits[1].floorCount, 2);
            assert.equal(graph.commits[2].floorCount, 3);
            assert.equal(graph.commits[1].parentId, graph.commits[0].id);
            assert.equal(graph.commits[2].parentId, graph.commits[1].id);
            assert.equal(graph.commits.at(-1).integrity, `g${g}-3`);
            assert.equal(graph.commits.at(-1).isBranchHead, true);
        }
    });

    it('F1 -> state_only -> F2 -> state_only -> branch F3 在 includeStateUpdates=false 下 0 孤立节点且边与 parentId 完整连通', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'BridgeChar', enabled: true });

        const f1 = makeMsg(0, '第一楼开场', { is_user: true });
        const f2 = makeMsg(1, '第二楼回复', { is_user: false });
        const f3Main = makeMsg(2, '主线第三楼', { is_user: true });
        const f3Branch = makeMsg(2, '支线第三楼', { is_user: true });

        // F1
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'BridgeChar',
            chatName: 'main-chat',
            header: makeBaseHeader('b1'),
            body: [f1],
            integrity: 'b1',
        });
        // F1 后的纯状态修订（is_state_only = 1）
        scheduleTimelineSnapshot(owner, {
            kind: 'state_change',
            isGroup: false,
            familyKey: 'BridgeChar',
            chatName: 'main-chat',
            sidecarPatch: { memory_graph: { step: 1 } },
        });
        // F2
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'BridgeChar',
            chatName: 'main-chat',
            header: makeBaseHeader('b2'),
            body: [f1, f2],
            integrity: 'b2',
            mutationHint: { kind: 'append', startIndex: 1 },
        });
        // F2 后的纯状态修订（is_state_only = 1）与 edit_autosave
        scheduleTimelineSnapshot(owner, {
            kind: 'state_change',
            isGroup: false,
            familyKey: 'BridgeChar',
            chatName: 'main-chat',
            sidecarPatch: { memory_graph: { step: 2 } },
        });
        // 主线推进 F3
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'BridgeChar',
            chatName: 'main-chat',
            header: makeBaseHeader('b3'),
            body: [f1, f2, f3Main],
            integrity: 'b3',
            mutationHint: { kind: 'append', startIndex: 2 },
        });
        // 从 F2 分叉出新分支 branch F3（其 fork_from_commit_id 落在 F2 附近的 state_only 或 F2）
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'BridgeChar',
            chatName: 'branch-chat',
            header: makeBaseHeader('bb1', { main_chat: 'main-chat' }),
            body: [f1, f2, f3Branch],
            integrity: 'bb1',
            opReason: 'branch',
        });
        await flushTimelineQueue(owner.handle);

        const graph = await getTimelineGraph(owner, {
            isGroup: false,
            familyKey: 'BridgeChar',
            mode: 'smart',
            includeStateUpdates: false,
            includeAutosave: false,
        });

        // 不应包含被隐藏的纯状态中间节点
        assert.ok(graph.commits.every((c) => !c.isStateOnly), '未勾选含状态修订时不应暴露中间 state_only 节点');
        assert.equal(graph.commits.length, 4, '应精确展示 F1、F2、主线 F3 与支线 F3 共 4 个可见节点');

        const visibleIds = new Set(graph.commits.map((c) => c.id));
        const roots = graph.commits.filter((c) => !c.parentId);
        assert.equal(roots.length, 1, '整棵图谱应仅有唯一根节点 F1，绝不允许出现孤立子树');
        assert.equal(roots[0].floorCount, 1);

        // 每个非根节点都必须拥有指向可见集合内的 parentId 与对应的边
        const incomingByTarget = new Map();
        for (const e of graph.edges) {
            assert.ok(visibleIds.has(e.source), `边 source 不在可见集合中: ${e.source}`);
            assert.ok(visibleIds.has(e.target), `边 target 不在可见集合中: ${e.target}`);
            incomingByTarget.set(e.target, e.source);
        }
        for (const c of graph.commits) {
            if (c.id === roots[0].id) continue;
            assert.ok(c.parentId && visibleIds.has(c.parentId), `可见节点 ${c.id} 的 parentId (${c.parentId}) 断链`);
            assert.equal(incomingByTarget.get(c.id), c.parentId, `可见节点 ${c.id} 缺少与 parentId 对齐的入边`);
        }

        // 所有分支的 forkFromCommitId 若非空，也必须落在可见集合内
        for (const b of graph.branches) {
            if (b.forkFromCommitId) {
                assert.ok(visibleIds.has(b.forkFromCommitId), `分支 ${b.name} 的 forkFromCommitId 指向隐藏节点`);
            }
        }
    });

    it('swipeClusters 子项与各类提交均带非空真实正文 previewText，且 diffCommits 返回前 20 项截断 variableDiffs', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'PreviewChar', enabled: true });

        const f0 = makeMsg(0, '   我们去旧港找那块怀表吧。\n\n   不要惊动守卫。  ', { is_user: true });
        const f1s0 = makeMsg(1, '  第一候选：夜色下旧港栈桥静悄悄的。\n\n远处传来钟声。 ', {
            is_user: false,
            swipes: ['  第一候选：夜色下旧港栈桥静悄悄的。\n\n远处传来钟声。 '],
            swipe_id: 0,
        });
        const f1s1 = makeMsg(1, '第二候选：表盖内侧刻着编号 042，金属边缘还有划痕。', {
            is_user: false,
            swipes: [
                '  第一候选：夜色下旧港栈桥静悄悄的。\n\n远处传来钟声。 ',
                '第二候选：表盖内侧刻着编号 042，金属边缘还有划痕。',
            ],
            swipe_id: 1,
        });
        const f1EmptyTail = makeMsg(2, '   \n  ', { is_user: false, is_system: true });

        // 构造超过 20 个变量变更与超长单值（>120 字符）测试截断
        const vars1 = { hp: 100, mood: '平静', longMemo: '旧记录'.repeat(60) };
        const vars2 = { hp: 85, mood: '警觉', longMemo: '新记录'.repeat(60) };
        for (let i = 1; i <= 25; i++) {
            vars2[`k_${String(i).padStart(2, '0')}`] = `新增变量值_${i}`;
        }

        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'PreviewChar',
            chatName: 'preview-main',
            header: makeBaseHeader('p1', { variables: vars1 }),
            body: [f0, f1s0],
            integrity: 'p1',
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'patch',
            isGroup: false,
            familyKey: 'PreviewChar',
            chatName: 'preview-main',
            header: makeBaseHeader('p2', { variables: vars1 }),
            body: [f0, f1s1],
            integrity: 'p2',
            opReason: 'swipe_new',
        });
        // 手动快照（即使末楼为空系统占位也应回退提取上一楼真实正文，且不被 label 污染）
        scheduleTimelineSnapshot(owner, {
            kind: 'manual',
            isGroup: false,
            familyKey: 'PreviewChar',
            chatName: 'preview-main',
            header: makeBaseHeader('p3', { variables: vars2 }),
            body: [f0, f1s1, f1EmptyTail],
            integrity: 'p3',
            opReason: 'manual_snapshot',
            label: '立即快照',
            pinned: true,
            forceSnapshot: true,
        });
        await flushTimelineQueue(owner.handle);

        const graph = await getTimelineGraph(owner, { isGroup: false, familyKey: 'PreviewChar', mode: 'smart' });
        assert.ok(graph.swipeClusters.length >= 1);
        for (const cl of graph.swipeClusters) {
            assert.ok(Array.isArray(cl.commits) && cl.commits.length >= 1);
            assert.ok(Array.isArray(cl.items) && cl.items.length === cl.commits.length);
            for (const item of cl.items) {
                assert.ok(item.previewText && item.previewText.length > 0, 'Swipe 候选子项必须带非空 previewText');
                assert.ok(!item.previewText.includes('\n'), 'Swipe 预览文本不应包含换行');
                assert.ok(item.previewText.length <= 80, `Swipe 预览文本应 <= 80 字，实际 ${item.previewText.length}`);
            }
        }

        const manualCommit = graph.commits.find((c) => c.opReason === 'manual_snapshot');
        assert.ok(manualCommit);
        assert.equal(manualCommit.label, '立即快照');
        assert.ok(manualCommit.previewText.includes('表盖内侧刻着编号 042'), `手动快照应带真实对话摘录，实际: ${manualCommit.previewText}`);

        const firstCommit = graph.commits[0];
        const diff = await diffCommits(owner, {
            isGroup: false,
            familyKey: 'PreviewChar',
            fromCommitId: firstCommit.id,
            toCommitId: manualCommit.id,
        });
        assert.ok(Array.isArray(diff.variableDiffs));
        assert.equal(diff.variableDiffs.length, 20, 'variableDiffs 应最多返回前 20 个变更键');
        const hpDiff = diff.variableDiffs.find((v) => v.key === 'hp');
        assert.deepEqual(hpDiff, { key: 'hp', before: '100', after: '85' });
        const longDiff = diff.variableDiffs.find((v) => v.key === 'longMemo');
        if (longDiff) {
            assert.ok(longDiff.before.length <= 120 && longDiff.after.length <= 120);
        }
    });

    it('diffCommits 跨 60 楼防爆分页、紧凑新增预览、超长修改截断及 getCommitDetail previewOnly 正常生效', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'DiffScaleChar', enabled: true });

        const bigParagraph = '旧港夜色与潮汐故事正文段落。'.repeat(120); // ~1,680 字符/楼
        const hugeBefore = '原版超长修改楼层内容。'.repeat(2600); // ~28,600 字符 (>24,000)
        const hugeAfter = '新版超长修改楼层内容。'.repeat(2600);

        const bodyStart = [
            makeMsg(0, hugeBefore, { is_user: false }),
        ];
        const bodyLater = [
            makeMsg(0, hugeAfter, { is_user: false }),
        ];
        for (let i = 1; i <= 60; i++) {
            bodyLater.push(makeMsg(i, `第 ${i} 楼：${bigParagraph}`, { is_user: i % 2 === 1 }));
        }

        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'DiffScaleChar',
            chatName: 'scale-chat',
            header: makeBaseHeader('ds-1'),
            body: bodyStart,
            integrity: 'ds-1',
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'DiffScaleChar',
            chatName: 'scale-chat',
            header: makeBaseHeader('ds-2'),
            body: bodyLater,
            integrity: 'ds-2',
        });
        await flushTimelineQueue(owner.handle);

        const graph = await getTimelineGraph(owner, { isGroup: false, familyKey: 'DiffScaleChar' });
        assert.equal(graph.commits.length, 2);
        const [c1, c2] = graph.commits;

        // 默认选项：分页默认 40 条，totalFloorDiffs = 61，added 楼层返回紧凑 preview 防止响应体爆炸
        const diffDefault = await diffCommits(owner, {
            isGroup: false,
            familyKey: 'DiffScaleChar',
            fromCommitId: c1.id,
            toCommitId: c2.id,
        });
        assert.equal(diffDefault.totalFloorDiffs, 61);
        assert.deepEqual(diffDefault.summary, { added: 60, removed: 0, modified: 1 });
        assert.equal(diffDefault.truncated, true);
        assert.equal(diffDefault.floorDiffs.length, 40);

        // 第 0 楼为 modified 且超过 24,000 字，应被截断并标 textTruncated: true
        const f0Diff = diffDefault.floorDiffs[0];
        assert.equal(f0Diff.changeType, 'modified');
        assert.equal(f0Diff.textTruncated, true);
        assert.ok(f0Diff.beforeMes.length <= 24001 && f0Diff.afterMes.length <= 24001);
        assert.equal(f0Diff.beforeChars, hugeBefore.length);
        assert.equal(f0Diff.afterChars, hugeAfter.length);

        // 第 1 楼为 added 且总差异 > 5，应紧凑返回 <= 260 字预览与完整 afterChars
        const f1Diff = diffDefault.floorDiffs[1];
        assert.equal(f1Diff.changeType, 'added');
        assert.equal(f1Diff.textTruncated, true);
        assert.ok(f1Diff.afterPreview.length <= 260 && f1Diff.afterMes.length <= 260);
        assert.ok(f1Diff.afterChars > 1500);

        // 第二页分页（offset=40, limit=40）返回剩余 21 条且 truncated=false
        const diffPage2 = await diffCommits(owner, {
            isGroup: false,
            familyKey: 'DiffScaleChar',
            fromCommitId: c1.id,
            toCommitId: c2.id,
            offset: 40,
            limit: 40,
        });
        assert.equal(diffPage2.floorDiffs.length, 21);
        assert.equal(diffPage2.truncated, false);

        // limit=0 表示不限条数
        const diffAll = await diffCommits(owner, {
            isGroup: false,
            familyKey: 'DiffScaleChar',
            fromCommitId: c1.id,
            toCommitId: c2.id,
            limit: 0,
        });
        assert.equal(diffAll.floorDiffs.length, 61);
        assert.equal(diffAll.truncated, false);

        // 验证 getCommitDetail 返回 preview 与 mesLength，且 previewOnly=true 仅回紧凑预览
        const detailFull = await getCommitDetail(owner, {
            isGroup: false,
            familyKey: 'DiffScaleChar',
            commitId: c2.id,
            floorOffset: 1,
            floorLimit: 2,
        });
        assert.equal(detailFull.floors[0].mesLength, bodyLater[1].mes.length);
        assert.ok(detailFull.floors[0].preview.length <= 260);
        assert.equal(detailFull.floors[0].mes.length, bodyLater[1].mes.length);

        const detailPreview = await getCommitDetail(owner, {
            isGroup: false,
            familyKey: 'DiffScaleChar',
            commitId: c2.id,
            floorOffset: 1,
            floorLimit: 2,
            previewOnly: true,
        });
        assert.equal(detailPreview.previewOnly, true);
        assert.equal(detailPreview.floors[0].mesLength, bodyLater[1].mes.length);
        assert.ok(detailPreview.floors[0].mes.length <= 260);
    });

    it('openTimelineDb 并发冷打开去重且不泄漏句柄', async () => {
        const { dbPath } = resolveTargetDbPath(owner, { isGroup: false, familyKey: 'ConcurrentOpenChar' });
        const [db1, db2, db3, db4] = await Promise.all([
            openTimelineDb(dbPath, { createIfMissing: true }),
            openTimelineDb(dbPath, { createIfMissing: true }),
            openTimelineDb(dbPath, { createIfMissing: true }),
            openTimelineDb(dbPath, { createIfMissing: true }),
        ]);
        assert.ok(db1);
        assert.equal(db1, db2);
        assert.equal(db2, db3);
        assert.equal(db3, db4);
    });

    it('并发 runGc 与 64 楼分片冷建互斥不误删在途 CAS blob，且缺失记录返回 TIMELINE_NOT_FOUND 404', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'ChunkedGcChar', enabled: true });

        const bigBody = [];
        for (let i = 0; i < 150; i++) {
            bigBody.push(makeMsg(i, `分片楼层 ${i} `.repeat(20), { is_user: i % 2 === 0 }));
        }

        // 先触发跨 yieldEventLoop 的分片写入，同时立刻发起 aggressive GC（不先调 flush）
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'ChunkedGcChar',
            chatName: 'chunked-chat',
            header: makeBaseHeader('chunk-1'),
            body: bigBody,
            integrity: 'chunk-1',
        });

        const gcRes = await runGc(owner, {
            isGroup: false,
            familyKey: 'ChunkedGcChar',
            aggressive: true,
        });
        assert.equal(typeof gcRes.removedCommits, 'number');

        const graph = await getTimelineGraph(owner, { isGroup: false, familyKey: 'ChunkedGcChar' });
        assert.equal(graph.commits.length, 1);
        const restored = await reconstructCommit(owner, {
            isGroup: false,
            familyKey: 'ChunkedGcChar',
            commitId: graph.commits[0].id,
        });
        assert.equal(restored.body.length, 150);

        // 缺失提交/分支应统一带 TIMELINE_NOT_FOUND (404)，且 withSafeWriteGate 绝不重跑业务异常
        await assert.rejects(
            () => updateCommitMeta(owner, {
                isGroup: false,
                familyKey: 'ChunkedGcChar',
                commitId: 'non-existent-commit',
                pinned: true,
            }),
            (err) => err?.code === 'TIMELINE_NOT_FOUND' && err?.status === 404,
        );
        await assert.rejects(
            () => renameBranch(owner, {
                isGroup: false,
                familyKey: 'ChunkedGcChar',
                branchId: 'non-existent-branch',
                name: 'nope',
            }),
            (err) => err?.code === 'TIMELINE_NOT_FOUND' && err?.status === 404,
        );
    });
});
