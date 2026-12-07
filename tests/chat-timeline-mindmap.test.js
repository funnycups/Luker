/* eslint-disable jest/expect-expect */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from '@jest/globals';

import { openTimelineDb } from '../src/chats/timeline/driver.js';
import {
    cleanStoryExcerpt,
    createManualCheckpoint,
    flushTimelineQueue,
    getTimelineGraph,
    getTimelineMindmap,
    reconstructCommit,
    resetTimelineRuntimeStateForTests,
    resolveFloorSnapshot,
    scheduleTimelineSnapshot,
    setTargetBackupEnabled,
} from '../src/chats/timeline/index.js';
import {
    cleanStoryExcerptStrict,
    cleanStoryText,
    compactBranchLabel,
    resolveFloorSnapshotFromDb,
} from '../src/chats/timeline/mindmap.js';
import { resolveTargetDbPath } from '../src/chats/timeline/paths.js';
import { buildTimeMachineIndex, resolveSnapshotWindowFromDb } from '../src/chats/timeline/timemachine.js';

let tmpRoot = '';
let owner = null;

function createTempOwner() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-mm-test-'));
    return {
        handle: 'test-user',
        directories: { root: dir },
    };
}

function makeHeader(integrity = 'int-1', extraMeta = {}) {
    return {
        user_name: '旅行者',
        character_name: '苏晓月',
        chat_metadata: {
            integrity,
            ...extraMeta,
        },
    };
}

function makeMsg(index, text, opts = {}) {
    const isUser = opts.is_user ?? (index % 2 === 0);
    return {
        name: isUser ? '旅行者' : '苏晓月',
        is_user: isUser,
        is_system: false,
        send_date: `2026-12-07 20:${String(index % 60).padStart(2, '0')}`,
        mes: text,
        ...opts,
    };
}

beforeEach(() => {
    resetTimelineRuntimeStateForTests();
    owner = createTempOwner();
    tmpRoot = owner.directories.root;
});

afterEach(() => {
    resetTimelineRuntimeStateForTests();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

describe('chat-timeline mindmap: 脏标签清洗、Radix 路径压缩与按楼精准恢复', () => {
    it('cleanStoryExcerpt 剥离 <thinking>/<think>/<UpdateVariable>/<style>/<script>/<!-- -->/<details>/HTML 与未闭合标签，且空剥离回退原文', () => {
        const dirty = [
            '<thinking>内部推理步骤：分析角色心理</thinking>',
            '<think>第二段思考</think>',
            '<UpdateVariable>setvar hp=80</UpdateVariable>',
            '<style>.foo{color:red}</style><script>alert(1)</script>',
            '<!-- 隐藏注释 -->',
            '<details><summary>状态栏</summary>HP 80</details>',
            '<div class="prose">推开旧港木门，<b>海风</b>卷着咸味涌了进来。</div>',
            '<thinking>末尾未闭合推理内容',
        ].join('\n');

        const cleaned = cleanStoryExcerpt(dirty, 80);
        assert.equal(cleaned, '推开旧港木门， 海风 卷着咸味涌了进来。');
        assert.ok(!cleaned.includes('内部推理'));
        assert.ok(!cleaned.includes('UpdateVariable'));
        assert.ok(!cleaned.includes('alert'));
        assert.ok(!cleaned.includes('末尾未闭合'));

        // 若剥离完为空，回退原始文本去换行截断，不返回空串
        const onlyDirty = '<thinking>   仅包含思考内容\n第二行   </thinking>';
        const fallback = cleanStoryExcerpt(onlyDirty, 30);
        assert.ok(fallback.length > 0 && fallback.includes('仅包含思考内容'));

        // 同步前端新规则：thought/cot/reasoning/analysis/scratchpad/statusbar/memory_table、裸闭合标签与 ### 正文 截取
        const nakedCloseText = '前置预设自检与内心独白...</thinking>\n<cot>草稿</cot><statusbar>HP:90</statusbar><memory_table>表</memory_table>真正露出的对话正文！';
        assert.equal(cleanStoryText(nakedCloseText), '真正露出的对话正文！');

        const markerText = '自检：检查人设一致性、避免 OOC、控制篇幅与情绪节奏。\n### 正文\n雨滴敲打着咖啡馆玻璃窗。';
        assert.equal(cleanStoryText(markerText), '雨滴敲打着咖啡馆玻璃窗。');

        // compactBranchLabel 放宽至 48 字符，避免长中文支线名被截掉尾字
        const longBranchName = '苏晓月重逢后的雨夜咖啡馆支线';
        assert.equal(compactBranchLabel(`${longBranchName} - 2026-12-07@20h 40m 12s`), longBranchName);
        const name41 = '零一二三四五六七八九零一二三四五六七八九零一二三四五六七八九零一二三四五咖啡馆支线';
        assert.equal(name41.length, 41);
        assert.equal(compactBranchLabel(name41), name41);

        // 增强通配 think_*、*_hud、meow_FM 与 <content> 正文提取
        const nyaText = [
            '<think_nya>思考草稿~ 先整理一下本轮剧情节奏与角色语气</think_nya>',
            '<zy_hud>时间：20:15｜地点：旧书店</zy_hud>',
            '<meow_FM>背景音：细雨</meow_FM>',
            '<time_format>2026-12-07</time_format>',
            '<content>她合上手中的旧画册，抬头冲你笑了一下。</content>',
        ].join('\n');
        assert.equal(cleanStoryText(nyaText), '她合上手中的旧画册，抬头冲你笑了一下。');
        assert.ok(!cleanStoryExcerpt(nyaText, 60).includes('思考草稿'));
        assert.ok(!cleanStoryExcerpt(nyaText, 60).includes('2026-12-07'));
    });

    it('单线 51 楼无分叉合并为 1 张连续段卡，且库不存在时返回安全空结构', async () => {
        const empty = await getTimelineMindmap(owner, { isGroup: false, familyKey: 'NoSuchCard' });
        assert.deepEqual(empty, {
            roots: [],
            nodes: [],
            edges: [],
            stats: {
                maxFloor: 0,
                segmentCount: 0,
                branchCount: 0,
                checkpointCount: 0,
                deletedCount: 0,
                commitCount: 0,
            },
        });

        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'Single51', enabled: true });

        const body = [];
        for (let i = 0; i < 51; i++) {
            body.push(makeMsg(i, `<thinking>思考 ${i}</thinking>第 ${i + 1} 楼干净对话正文。`, {
                is_user: i % 2 === 0,
                extra: { step: i },
            }));
            scheduleTimelineSnapshot(owner, {
                kind: i === 0 ? 'save' : 'append',
                isGroup: false,
                familyKey: 'Single51',
                chatName: 'main',
                header: makeHeader(`s-${i}`),
                body: body.slice(),
                integrity: `s-${i}`,
                mutationHint: i === 0 ? undefined : { kind: 'append', startIndex: i },
            });
        }
        // 末楼连续 swipe 3 次但未继续往下聊，应聚合为 altVersionCount 而非拆成 3 张卡
        const swipedMsg = {
            ...body[50],
            mes: '第 51 楼候选回复 B',
            swipes: [body[50].mes, '第 51 楼候选回复 B', '第 51 楼候选回复 C'],
            swipe_id: 1,
        };
        scheduleTimelineSnapshot(owner, {
            kind: 'patch',
            isGroup: false,
            familyKey: 'Single51',
            chatName: 'main',
            header: makeHeader('s-swipe'),
            body: [...body.slice(0, 50), swipedMsg],
            integrity: 's-swipe',
            opReason: 'swipe_new',
        });
        await flushTimelineQueue(owner.handle);

        const mm = await getTimelineMindmap(owner, { isGroup: false, familyKey: 'Single51' });
        assert.equal(mm.roots.length, 1);
        assert.equal(mm.nodes.length, 1, '无分叉单线 51 楼应合并为恰好 1 张卡片');
        assert.equal(mm.edges.length, 0);

        const seg = mm.nodes[0];
        assert.equal(seg.startFloor, 1);
        assert.equal(seg.endFloor, 51);
        assert.equal(seg.floorCount, 51);
        assert.equal(seg.kind, 'main');
        assert.equal(seg.isCurrent, true);
        assert.ok(seg.startExcerpt.includes('第 1 楼干净对话正文'));
        assert.ok(!seg.startExcerpt.includes('<thinking>'));
        assert.ok(seg.endExcerpt.includes('第 51 楼候选回复 B'));
        assert.ok(seg.altVersionCount >= 2, `末楼 3 个 swipe 应体现 >=2 额外候选版本，实际 ${seg.altVersionCount}`);
    });

    it('1~10 楼相同、第 11 楼分叉出主线/重抽/手动分支，且中间 ⭐ 存档点准确切段', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'Fork11', enabled: true });

        // 先聊 1..10 楼
        const prefix10 = [];
        for (let i = 0; i < 10; i++) {
            prefix10.push(makeMsg(i, `共同剧情第 ${i + 1} 楼`, { is_user: i % 2 === 0 }));
            scheduleTimelineSnapshot(owner, {
                kind: i === 0 ? 'save' : 'append',
                isGroup: false,
                familyKey: 'Fork11',
                chatName: 'main-story',
                header: makeHeader(`f-${i}`, { variables: { floorVar: i + 1 } }),
                body: prefix10.slice(),
                integrity: `f-${i}`,
                sidecars: { memory_graph: { atFloor: i + 1 } },
            });
        }
        await flushTimelineQueue(owner.handle);

        // 在第 5 楼对应的历史 commit 上打 ⭐ 手动存档点
        const graph10 = await getTimelineGraph(owner, { isGroup: false, familyKey: 'Fork11' });
        const floor5Commit = graph10.commits.find((c) => c.floorCount === 5);
        assert.ok(floor5Commit);
        await createManualCheckpoint(owner, {
            isGroup: false,
            familyKey: 'Fork11',
            commitId: floor5Commit.id,
            floorIndex: 4,
            name: '发现旧港编号',
            note: '重要线索',
        });

        // 第 11 楼：先生成 AI 回复 v1，然后 Regenerate 成 v2，再继续沿 v2 聊到 13 楼
        const f11RegenOld = makeMsg(10, '重抽前的第 11 楼：留在栈桥', { is_user: false });
        const f11Main = makeMsg(10, '主线第 11 楼：潜入钟楼', { is_user: false });
        const f12Main = makeMsg(11, '主线第 12 楼：打开暗门', { is_user: true });
        const f13Main = makeMsg(12, '主线第 13 楼：找到日记', { is_user: false });

        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'Fork11',
            chatName: 'main-story',
            header: makeHeader('f-11-old'),
            body: [...prefix10, f11RegenOld],
            integrity: 'f-11-old',
            opReason: 'ai_reply',
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'patch',
            isGroup: false,
            familyKey: 'Fork11',
            chatName: 'main-story',
            header: makeHeader('f-11-rm'),
            body: prefix10.slice(),
            integrity: 'f-11-rm',
            opReason: 'regen_remove',
            opTurnId: 'turn-11',
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'Fork11',
            chatName: 'main-story',
            header: makeHeader('f-11-new'),
            body: [...prefix10, f11Main],
            integrity: 'f-11-new',
            opReason: 'regen_reply',
            opTurnId: 'turn-11',
        });
        // 从第 10 楼创建手动分支（即使带不同大状态/extra 微抖动，前 10 楼仍应与主干合并！）
        const prefix10WithJitter = prefix10.map((m, idx) => ({
            ...m,
            extra: { jitterToken: 999 + idx },
        }));
        const f11Branch = makeMsg(10, '支线第 11 楼：搭乘夜航船离开', { is_user: false });
        const f12Branch = makeMsg(11, '支线第 12 楼：雾中遇险', { is_user: true });
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'Fork11',
            chatName: 'branch-sea',
            header: makeHeader('b-sea', { main_chat: 'main-story' }),
            body: [...prefix10WithJitter, f11Branch, f12Branch],
            integrity: 'b-sea',
            opReason: 'branch',
        });

        // 随后在主线继续推进至第 13 楼（使主线成为最新写入的 isCurrent 段）
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'Fork11',
            chatName: 'main-story',
            header: makeHeader('f-13-main'),
            body: [...prefix10, f11Main, f12Main, f13Main],
            integrity: 'f-13-main',
        });
        await flushTimelineQueue(owner.handle);

        const mm = await getTimelineMindmap(owner, { isGroup: false, familyKey: 'Fork11' });
        assert.equal(mm.roots.length, 1);

        // 应出现：1~5 ⭐存档点段 -> 6~10 共同主干 -> 分叉出 11~13 主线、11 重抽、11~12 手动分支
        const cpSeg = mm.nodes.find((n) => n.startFloor === 1 && n.endFloor === 5);
        const sharedSeg = mm.nodes.find((n) => n.startFloor === 6 && n.endFloor === 10);
        const mainSeg = mm.nodes.find((n) => n.startFloor === 11 && n.endFloor === 13);
        const regenSeg = mm.nodes.find((n) => n.startFloor === 11 && n.endFloor === 11 && n.kind === 'regen');
        const branchSeg = mm.nodes.find((n) => n.startFloor === 11 && n.endFloor === 12 && n.kind === 'branch');

        assert.ok(cpSeg && cpSeg.kind === 'checkpoint' && cpSeg.checkpointName === '发现旧港编号');
        assert.ok(sharedSeg && sharedSeg.parentId === cpSeg.id && sharedSeg.kind === 'shared');
        assert.ok(mainSeg && mainSeg.parentId === sharedSeg.id && mainSeg.forkFloor === 11 && mainSeg.isCurrent === true);
        assert.ok(regenSeg && regenSeg.parentId === sharedSeg.id && regenSeg.forkFloor === 11);
        assert.ok(branchSeg && branchSeg.parentId === sharedSeg.id && branchSeg.forkFloor === 11);
        assert.equal(mm.edges.length, mm.nodes.length - 1);

        // 验证 resolveFloorSnapshot：对 11~13 主线段选第 5 楼应精确命中历史 commit，选第 11 楼应列出重抽/支线可选版本
        const snap5 = await resolveFloorSnapshot(owner, {
            isGroup: false,
            familyKey: 'Fork11',
            headCommitId: mainSeg.headCommitId,
            targetFloor: 5,
            contextRadius: 1,
        });
        assert.equal(snap5.isExactCommit, true);
        assert.equal(snap5.exactCommitId, floor5Commit.id);
        assert.equal(snap5.checkpointName, '发现旧港编号');
        assert.deepEqual(snap5.floors.map((f) => f.floor), [4, 5, 6]);

        const snap11 = await resolveFloorSnapshot(owner, {
            isGroup: false,
            familyKey: 'Fork11',
            headCommitId: mainSeg.headCommitId,
            targetFloor: 11,
            contextRadius: 1,
        });
        assert.ok(snap11.versions.length >= 3, `第 11 楼应聚合主线+重抽+支线版本，实际 ${snap11.versions.length}`);
        assert.ok(snap11.versions.some((v) => v.preview.includes('潜入钟楼')));
        assert.ok(snap11.versions.some((v) => v.preview.includes('留在栈桥')));
        assert.ok(snap11.versions.some((v) => v.preview.includes('搭乘夜航船')));

        // 验证 reconstructCommit 按 targetFloor=5 精确命中历史状态快照（含当时 variables 与 sidecars）
        const exactRestore = await reconstructCommit(owner, {
            isGroup: false,
            familyKey: 'Fork11',
            commitId: mainSeg.headCommitId,
            targetFloor: 5,
        });
        assert.equal(exactRestore.exactStateMatch, true);
        assert.equal(exactRestore.body.length, 5);
        assert.equal(exactRestore.header.chat_metadata.variables.floorVar, 5);
        assert.equal(exactRestore.sidecars.memory_graph.atFloor, 5);
    });

    it('支持多开场白多根、已删/截断保护卡、以及无精确历史提交时的截断恢复与 targetSwipeId 切换', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'MultiRoot', enabled: true });

        // 聊天 A：一次性整档导入 6 楼（中间第 3 楼无独立历史 commit，验证截断恢复 exactStateMatch=false）
        const chatABody = [
            makeMsg(0, '开场白 A：学院开学日', { is_user: false }),
            makeMsg(1, 'A2 回复', { is_user: true }),
            makeMsg(2, 'A3 回复', {
                is_user: false,
                swipes: ['A3 候选 0', 'A3 候选 1'],
                swipe_id: 0,
                swipe_info: [{ send_date: 't0' }, { send_date: 't1', extra: { chosen: 1 } }],
            }),
            makeMsg(3, 'A4 回复', { is_user: true }),
            makeMsg(4, 'A5 回复', { is_user: false }),
            makeMsg(5, 'A6 回复', { is_user: true }),
        ];
        scheduleTimelineSnapshot(owner, {
            kind: 'import',
            isGroup: false,
            familyKey: 'MultiRoot',
            chatName: 'chat-a',
            header: makeHeader('a-import'),
            body: chatABody,
            integrity: 'a-import',
        });

        // 聊天 A 截断到第 2 楼再走新路 A3' -> 应保留 3..6 为已删/截断保护卡
        scheduleTimelineSnapshot(owner, {
            kind: 'patch',
            isGroup: false,
            familyKey: 'MultiRoot',
            chatName: 'chat-a',
            header: makeHeader('a-cut'),
            body: chatABody.slice(0, 2),
            integrity: 'a-cut',
            opReason: 'truncate',
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'MultiRoot',
            chatName: 'chat-a',
            header: makeHeader('a-new'),
            body: [...chatABody.slice(0, 2), makeMsg(2, 'A3 新路线：逃课去海边', { is_user: false })],
            integrity: 'a-new',
        });

        // 聊天 B：完全不同的开场白（第 2 个独立根），随后被删除留保护快照
        const chatBBody = [
            makeMsg(0, '开场白 B：赛博都市雨夜', { is_user: false }),
            makeMsg(1, 'B2 接入义体终端', { is_user: true }),
        ];
        scheduleTimelineSnapshot(owner, {
            kind: 'delete',
            isGroup: false,
            familyKey: 'MultiRoot',
            chatName: 'chat-b-deleted',
            header: makeHeader('b-del'),
            body: chatBBody,
            integrity: 'b-del',
            pinned: true,
        });
        await flushTimelineQueue(owner.handle);

        const mm = await getTimelineMindmap(owner, { isGroup: false, familyKey: 'MultiRoot' });
        assert.equal(mm.roots.length, 2, '两个不同开场白应生成 2 棵独立根树');
        assert.ok(mm.stats.deletedCount >= 2, `应包含截断保护卡与删聊保护卡，实际 ${mm.stats.deletedCount}`);

        const truncSeg = mm.nodes.find((n) => n.startFloor === 3 && n.endFloor === 6 && n.isDeleted);
        const delSeg = mm.nodes.find((n) => n.chatName === 'chat-b-deleted' && n.isDeleted);
        assert.ok(truncSeg, '截断前的 3~6 楼应作为保护卡留存');
        assert.ok(delSeg && delSeg.kind === 'deleted', '已删聊天应作为已删保护卡留存');

        // 对整档导入的 6 楼截断恢复到第 3 楼并切换 targetSwipeId=1
        const truncRestore = await reconstructCommit(owner, {
            isGroup: false,
            familyKey: 'MultiRoot',
            commitId: truncSeg.headCommitId,
            targetFloor: 3,
            targetSwipeId: 1,
        });
        assert.equal(truncRestore.exactStateMatch, false, '无精确停在第 3 楼的历史 commit 时应标 exactStateMatch=false');
        assert.equal(truncRestore.body.length, 3);
        assert.equal(truncRestore.body[2].swipe_id, 1);
        assert.equal(truncRestore.body[2].mes, 'A3 候选 1');
        assert.equal(truncRestore.body[2].send_date, 't1');
        assert.equal(truncRestore.body[2].extra.chosen, 1);
    });
});

describe('chat-timeline timemachine: 整体快照索引、分叉刻度、分页窗口与 300+ 楼采样上限', () => {
    it('空库返回安全空结构，且非法/缺失 headCommitId 抛出规范错误码', async () => {
        const { dbPath } = resolveTargetDbPath(owner, { isGroup: false, familyKey: 'EmptyTm' });
        const db = await openTimelineDb(dbPath, {
            createIfMissing: true,
            familyMeta: { familyId: 'char_EmptyTm', isGroup: false, familyKey: 'EmptyTm' },
        });
        const emptyIdx = buildTimeMachineIndex(db);
        assert.deepEqual(emptyIdx, {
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
        });

        assert.throws(
            () => resolveSnapshotWindowFromDb(db, { headCommitId: '' }),
            (err) => err?.code === 'INVALID_ARGUMENT' && err?.status === 400,
        );
        assert.throws(
            () => resolveSnapshotWindowFromDb(db, { headCommitId: 'c_not_exist' }),
            (err) => err?.code === 'TIMELINE_NOT_FOUND' && err?.status === 404,
        );
    });

    it('多分支 forkFloor / forkCount、精确历史 exactCommit、sidecarCount/metaKeyCount 与向上分页窗口完整生效', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'TmMulti', enabled: true });

        // 构造含超大 LWB_SNAP 的 header，验证 metaKeyCount 只读 manifest 顶层键不解压大值
        const bigSnap = {};
        for (let k = 0; k < 20; k++) {
            bigSnap[`k_${k}`] = { blob: 'x'.repeat(16000) };
        }

        const prefix5 = [];
        for (let i = 0; i < 5; i++) {
            prefix5.push(makeMsg(i, `<thought>思考${i}</thought>共同第 ${i + 1} 楼正文`, {
                is_user: i % 2 === 0,
                ...(i === 2 ? { swipes: ['共同第 3 楼正文', '共同第 3 楼候选 B'], swipe_id: 0 } : {}),
            }));
            scheduleTimelineSnapshot(owner, {
                kind: i === 0 ? 'save' : 'append',
                isGroup: false,
                familyKey: 'TmMulti',
                chatName: 'tm-main',
                header: makeHeader(`tm-${i}`, { LWB_SNAP: bigSnap, note_prompt: 'p', variables: { turn: i + 1 } }),
                body: prefix5.slice(),
                integrity: `tm-${i}`,
                sidecars: i >= 2 ? { memory_graph: { turn: i + 1 }, orchestrator: { ok: true } } : { memory_graph: { turn: i + 1 } },
            });
        }
        await flushTimelineQueue(owner.handle);

        // 在第 2 楼打手动 ⭐ 存档点
        const g5 = await getTimelineGraph(owner, { isGroup: false, familyKey: 'TmMulti' });
        const f2Commit = g5.commits.find((c) => c.floorCount === 2);
        assert.ok(f2Commit);
        await createManualCheckpoint(owner, {
            isGroup: false,
            familyKey: 'TmMulti',
            commitId: f2Commit.id,
            floorIndex: 1,
            name: '初遇存档点',
        });

        // 手动支线：1..3 相同，第 4 楼分叉出咖啡馆支线
        const branchBody = [
            ...prefix5.slice(0, 3),
            makeMsg(3, '咖啡馆支线第 4 楼：推开风铃木门', { is_user: false }),
            makeMsg(4, '咖啡馆支线第 5 楼：点了一杯手冲', { is_user: true }),
        ];
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'TmMulti',
            chatName: '咖啡馆支线',
            header: makeHeader('tm-b1', { main_chat: 'tm-main' }),
            body: branchBody,
            integrity: 'tm-b1',
            opReason: 'branch',
        });

        // 独立开场白的已删保护聊天（第 1 楼即与主线分歧 -> forkFloor === 1）
        scheduleTimelineSnapshot(owner, {
            kind: 'delete',
            isGroup: false,
            familyKey: 'TmMulti',
            chatName: 'deleted-alt',
            header: makeHeader('tm-del'),
            body: [makeMsg(0, '另一个完全不同的开场白', { is_user: false })],
            integrity: 'tm-del',
            pinned: true,
        });

        // 主线继续推进到第 6 楼，确保主线保持最新 isCurrent
        const mainBody6 = [...prefix5, makeMsg(5, '主线第 6 楼：抵达钟楼顶层', { is_user: false })];
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'TmMulti',
            chatName: 'tm-main',
            header: makeHeader('tm-6', { LWB_SNAP: bigSnap, note_prompt: 'p', variables: { turn: 6 } }),
            body: mainBody6,
            integrity: 'tm-6',
            sidecars: { memory_graph: { turn: 6 }, orchestrator: { ok: true } },
        });
        await flushTimelineQueue(owner.handle);

        const { dbPath } = resolveTargetDbPath(owner, { isGroup: false, familyKey: 'TmMulti' });
        const db = await openTimelineDb(dbPath, { createIfMissing: false });
        const index = buildTimeMachineIndex(db);

        assert.equal(index.tracks.length, 3, '应精确产出主线、咖啡馆支线与已删独立线 3 条轨道（中间存档点不重复出线）');
        assert.equal(index.tracks[0].isCurrent, true);
        assert.equal(index.defaultTrackId, index.tracks[0].trackId);
        assert.equal(index.tracks[0].forkFloor, null);
        assert.equal(index.tracks[2].isDeleted, true);
        assert.equal(index.tracks[2].forkFloor, 1);

        const cafeTrack = index.tracks.find((t) => t.chatName === '咖啡馆支线');
        assert.ok(cafeTrack);
        assert.equal(cafeTrack.kind, 'manual');
        assert.equal(cafeTrack.forkFloor, 4);

        // 主线刻度验证：第 2 楼 checkpoint、第 4 楼 forkCount >= 2、第 3 楼 hasSwipes & sidecarCount === 2
        const mainTrack = index.tracks[0];
        assert.equal(mainTrack.snapshots.length, 6);
        const tick2 = mainTrack.snapshots.find((s) => s.floor === 2);
        const tick3 = mainTrack.snapshots.find((s) => s.floor === 3);
        const tick4 = mainTrack.snapshots.find((s) => s.floor === 4);
        assert.equal(tick2.kind, 'checkpoint');
        assert.equal(tick2.checkpointName, '初遇存档点');
        assert.equal(tick2.isExactCommit, true);
        assert.equal(tick2.commitId, f2Commit.id);
        assert.equal(tick3.hasSwipes, true);
        assert.equal(tick3.sidecarCount, 2);
        assert.ok(tick4.forkCount >= 2 && tick4.kind === 'fork' && tick4.isKey === true);

        // 窗口查询：targetFloor = 4, limit = 2 -> messages 为 [3, 4]，versions 应含咖啡馆支线的 trackHeadCommitId
        const win4 = resolveSnapshotWindowFromDb(db, {
            headCommitId: mainTrack.headCommitId,
            targetFloor: 4,
            limit: 2,
            includeVersions: true,
        });
        assert.equal(win4.snapshot.isExactCommit, true);
        assert.equal(win4.snapshot.sidecarCount, 2);
        assert.deepEqual(win4.snapshot.sidecarNames, ['memory_graph', 'orchestrator']);
        assert.equal(win4.snapshot.metaKeyCount, 3); // LWB_SNAP, note_prompt, variables
        assert.deepEqual(win4.page, { startFloor: 3, endFloor: 4, hasMoreBefore: true, remainingBefore: 2 });
        assert.deepEqual(win4.messages.map((m) => m.floor), [3, 4]);
        assert.ok(!win4.messages[0].cleanText.includes('<thought>'));
        assert.ok(win4.versions.some((v) => v.trackHeadCommitId === cafeTrack.headCommitId && v.kind === 'manual'));

        // 向上翻页：endFloor = 2, limit = 2, includeVersions = false -> [1, 2] 且 versions 为空
        const winPrev = resolveSnapshotWindowFromDb(db, {
            headCommitId: mainTrack.headCommitId,
            targetFloor: 4,
            endFloor: 2,
            limit: 2,
            includeVersions: false,
        });
        assert.deepEqual(winPrev.page, { startFloor: 1, endFloor: 2, hasMoreBefore: false, remainingBefore: 0 });
        assert.deepEqual(winPrev.messages.map((m) => m.floor), [1, 2]);
        assert.deepEqual(winPrev.versions, []);
    });

    it('300+ 楼聊天刻度严格遵守 <= 240 硬上限，同时完整保留首尾与中间星标存档点', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'Tm320', enabled: true });

        const body320 = [];
        for (let i = 0; i < 320; i++) {
            body320.push(makeMsg(i, `长篇剧情第 ${i + 1} 楼：旅队继续穿越霜原。`, { is_user: i % 2 === 0 }));
        }

        // 拍 150 楼快照（挂星标）与 320 楼最终快照
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'Tm320',
            chatName: 'epic',
            header: makeHeader('e-150'),
            body: body320.slice(0, 150),
            integrity: 'e-150',
            opReason: 'checkpoint',
            isCheckpoint: true,
            label: '霜原中点站',
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'Tm320',
            chatName: 'epic',
            header: makeHeader('e-320'),
            body: body320,
            integrity: 'e-320',
            mutationHint: { kind: 'append', startIndex: 150 },
        });
        await flushTimelineQueue(owner.handle);

        const { dbPath } = resolveTargetDbPath(owner, { isGroup: false, familyKey: 'Tm320' });
        const db = await openTimelineDb(dbPath, { createIfMissing: false });

        const t0 = performance.now();
        const index = buildTimeMachineIndex(db);
        const elapsedMs = performance.now() - t0;

        assert.equal(index.tracks.length, 1);
        const track = index.tracks[0];
        assert.equal(track.totalFloors, 320);
        assert.ok(track.snapshots.length <= 240, `刻度总数不得超过 240，实际 ${track.snapshots.length}`);
        assert.equal(track.snapshots[0].floor, 1);
        assert.equal(track.snapshots.at(-1).floor, 320);

        const cpTick = track.snapshots.find((s) => s.floor === 150);
        assert.ok(cpTick && cpTick.kind === 'checkpoint' && cpTick.checkpointName === '霜原中点站' && cpTick.isKey);
        assert.ok(elapsedMs < 250, `320 楼索引构建应毫秒级完成，实际 ${elapsedMs.toFixed(2)}ms`);
    });

    it('脏 rec.preview 不泄露思考词（关键点按需解压真正正文、非关键点返空），且纯前缀 checkpoint 独立文件不产生重复轨道', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'TmCleanAndCp', enabled: true });

        // 构造每楼以 >140 字 <think_nya> 开头（导致 rec.preview 截断在未闭合 <think_nya> 内）的对话
        const longThink = `<think_nya>${'思考草稿~ 这是一段很长的内部思考链用于撑爆前一百二十字预览截断窗口。'.repeat(4)}</think_nya>`;
        const f1 = makeMsg(0, `${longThink}<content>第 1 楼真正正文：风雪初歇。</content>`, { is_user: false });
        const f2 = makeMsg(1, `${longThink}<content>第 2 楼普通中间正文：穿过长廊。</content>`, { is_user: false });
        const f3 = makeMsg(2, `${longThink}<content>第 3 楼真正正文：踏上木桥。</content>`, { is_user: false });
        const f4 = makeMsg(3, `${longThink}<content>第 4 楼真正正文：灯火微明。</content>`, { is_user: false });

        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'TmCleanAndCp',
            chatName: 'main',
            header: makeHeader('tc-1'),
            body: [f1],
            integrity: 'tc-1',
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'TmCleanAndCp',
            chatName: 'main',
            header: makeHeader('tc-2'),
            body: [f1, f2],
            integrity: 'tc-2',
            mutationHint: { kind: 'append', startIndex: 1 },
        });
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'TmCleanAndCp',
            chatName: 'main',
            header: makeHeader('tc-3'),
            body: [f1, f2, f3],
            integrity: 'tc-3',
            mutationHint: { kind: 'append', startIndex: 2 },
        });
        // 原生 Bookmark/Checkpoint 会创建独立 chatName（产生独立 branch_kind='checkpoint' 分支行）
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'TmCleanAndCp',
            chatName: 'main - Checkpoint #3',
            header: makeHeader('tc-cp3', { main_chat: 'main' }),
            body: [f1, f2, f3],
            integrity: 'tc-cp3',
            opReason: 'checkpoint',
            isCheckpoint: true,
            label: '木桥存档点',
        });
        // 主线继续推进到第 4 楼（完全包含 checkpoint 前缀）
        scheduleTimelineSnapshot(owner, {
            kind: 'append',
            isGroup: false,
            familyKey: 'TmCleanAndCp',
            chatName: 'main',
            header: makeHeader('tc-4'),
            body: [f1, f2, f3, f4],
            integrity: 'tc-4',
            mutationHint: { kind: 'append', startIndex: 3 },
        });
        await flushTimelineQueue(owner.handle);

        const { dbPath } = resolveTargetDbPath(owner, { isGroup: false, familyKey: 'TmCleanAndCp' });
        const db = await openTimelineDb(dbPath, { createIfMissing: false });
        const index = buildTimeMachineIndex(db);

        // 纯前缀 checkpoint 不应单独产生第二条重复轨道
        assert.equal(index.tracks.length, 1, `纯前缀 checkpoint 不应产生重复轨道，实际: ${index.tracks.map((t) => t.label).join(', ')}`);
        const mainTrack = index.tracks[0];
        assert.ok(mainTrack.lastExcerpt.includes('第 4 楼真正正文') && !mainTrack.lastExcerpt.includes('思考草稿'));

        const tick1 = mainTrack.snapshots.find((s) => s.floor === 1);
        const tick2 = mainTrack.snapshots.find((s) => s.floor === 2);
        const tick3 = mainTrack.snapshots.find((s) => s.floor === 3);
        const tick4 = mainTrack.snapshots.find((s) => s.floor === 4);
        assert.ok(tick1.excerpt.includes('第 1 楼真正正文') && !tick1.excerpt.includes('思考草稿'));
        // 非关键点遇截断脏思考预览必须直接返空，绝不泄露思考词
        assert.equal(tick2.isKey, false);
        assert.equal(tick2.excerpt, '');
        assert.equal(tick3.kind, 'checkpoint');
        assert.equal(tick3.checkpointName, '木桥存档点');
        assert.ok(tick3.excerpt.includes('第 3 楼真正正文') && !tick3.excerpt.includes('思考草稿'));
        assert.ok(tick4.excerpt.includes('第 4 楼真正正文') && !tick4.excerpt.includes('思考草稿'));
    });

    it('compactBranchLabel 保留时间戳后的 - Branch #N 尾标，stripDirtyStoryBlocks 防回溯/防误吞/剥嵌套 details 与截断开标签', () => {
        // 1) compactBranchLabel 仅剥离时间戳，保留后续 - Branch #1 与中文支线名
        assert.equal(
            compactBranchLabel('星辰旅途-SQL - 2026-10-30@14h12m34s093ms - Branch #1'),
            '星辰旅途-SQL - Branch #1',
        );
        assert.equal(
            compactBranchLabel('星辰旅途-SQL - 2026-12-07@19h 55m 12s - 咖啡馆支线'),
            '星辰旅途-SQL - 咖啡馆支线',
        );
        const longBranch = '超长主线剧场名称前缀为了测试四十八字上限专门延长的一段前缀文字 - 2026-10-30@14h12m34s093ms - Branch #1';
        const compactedLong = compactBranchLabel(longBranch);
        assert.ok(compactedLong.length <= 48, `超长分支名应截断到 <=48，实际 ${compactedLong.length}`);
        assert.ok(compactedLong.endsWith(' - Branch #1'), `超长截断应优先保留末段 Branch #1，实际: ${compactedLong}`);

        // 2) 无思考标签且无自检词的多节长文，即使 ### 正文 前超过 40 字也绝不误吞序幕
        const multiSectionProse = '序幕：深秋的细雨连续下了三天，旧港码头上的煤油灯在湿冷雾气里摇曳不定，渡轮汽笛远远传来。\n### 正文\n她收起雨伞推开了木门。';
        const proseCleaned = cleanStoryText(multiSectionProse);
        assert.ok(proseCleaned.includes('序幕：深秋的细雨'), `不应误吞正常序幕，实际: ${proseCleaned}`);
        assert.ok(proseCleaned.includes('她收起雨伞推开了木门。'));

        // 3) 80KB 连续空行 + ### 正文 无回溯性能退化
        const t0 = performance.now();
        const hugeBlank = `${'\n'.repeat(80000)}正文收尾`;
        const hugeResult = cleanStoryText(hugeBlank);
        const elapsed = performance.now() - t0;
        assert.equal(hugeResult, '正文收尾');
        assert.ok(elapsed < 200, `80KB 空行清洗不应发生指数回溯，实际 ${elapsed.toFixed(1)}ms`);

        // 4) 120 字预览截断在带属性未闭合开标签中间（无 `>`）时，strict 清洗必须完全剥离
        assert.equal(cleanStoryExcerptStrict('<think_nya attr="long_truncated_without_gt'), '');
        assert.equal(cleanStoryExcerptStrict('正常开头 <think_nya attr="mid_cut'), '正常开头');

        // 5) 嵌套 <details> 由内向外彻底剥离
        const nestedDetails = '<details><summary>外层</summary><details><summary>内层</summary>内部数据</details>外层残余</details>真正剧情正文。';
        assert.equal(cleanStoryText(nestedDetails), '真正剧情正文。');

        // 6) 正常长正文末尾出现孤立 </thinking> + 短附注，不得吞掉前面整段正文
        const strayClose = `${'长篇正常剧情正文描写海风与灯塔的光影交错。'.repeat(12)}</thinking>（完）`;
        const strayCleaned = cleanStoryText(strayClose);
        assert.ok(strayCleaned.includes('长篇正常剧情正文描写海风与灯塔'), `孤立尾闭合标签不应吞掉正文，实际: ${strayCleaned}`);
        assert.ok(!strayCleaned.includes('</thinking>'));
    });

    it('80+ 后续主线提交不挤掉早期平行分支 versions、旧 swipe 续聊分支不被吞、>240 isKey 必保首尾与 checkpoint、checkpoint 分支不抢占 isCurrent', async () => {
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'TmScaleFixes', enabled: true });

        // 1..3 共同前缀（第 3 楼带 2 个 swipe）
        const base3 = [
            makeMsg(0, '共同第 1 楼开场', { is_user: true }),
            makeMsg(1, '共同第 2 楼回应', { is_user: false }),
            makeMsg(2, '共同第 3 楼回复 A', {
                is_user: false,
                swipes: ['共同第 3 楼回复 A', '共同第 3 楼回复 B'],
                swipe_id: 0,
            }),
        ];
        for (let i = 0; i < 3; i++) {
            scheduleTimelineSnapshot(owner, {
                kind: i === 0 ? 'save' : 'append',
                isGroup: false,
                familyKey: 'TmScaleFixes',
                chatName: '主档 - 2026-10-30@14h12m34s093ms',
                header: makeHeader(`sf-init-${i}`),
                body: base3.slice(0, i + 1),
                integrity: `sf-init-${i}`,
            });
        }

        // 早期手动分支 Branch #1：在第 4 楼分叉
        const branch1Body = [
            ...base3,
            makeMsg(3, '早期 Branch #1 第 4 楼：走向北门', { is_user: false }),
        ];
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'TmScaleFixes',
            chatName: '主档 - 2026-10-30@14h12m34s093ms - Branch #1',
            header: makeHeader('sf-b1', { main_chat: '主档 - 2026-10-30@14h12m34s093ms' }),
            body: branch1Body,
            integrity: 'sf-b1',
            opReason: 'branch',
        });

        // 从第 3 楼旧 swipe 1（回复 B）续聊出去的平行分支，验证不被主线 swipes[] 文本去重吞掉
        const swipeBranchBody = [
            base3[0],
            base3[1],
            makeMsg(2, '共同第 3 楼回复 B', {
                is_user: false,
                swipes: ['共同第 3 楼回复 A', '共同第 3 楼回复 B'],
                swipe_id: 1,
            }),
            makeMsg(3, '从回复 B 续聊的第 4 楼剧情', { is_user: true }),
        ];
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'TmScaleFixes',
            chatName: '主档 - 2026-10-30@14h12m34s093ms - Swipe支线',
            header: makeHeader('sf-swb', { main_chat: '主档 - 2026-10-30@14h12m34s093ms' }),
            body: swipeBranchBody,
            integrity: 'sf-swb',
            opReason: 'branch',
        });

        // 主线继续推进 88 个提交（远超旧 LIMIT 80），把早期分支埋到时间轴很前面
        const mainBody = [...base3];
        for (let f = 3; f < 91; f++) {
            mainBody.push(makeMsg(f, `主线第 ${f + 1} 楼推进内容`, { is_user: f % 2 === 0 }));
            scheduleTimelineSnapshot(owner, {
                kind: 'append',
                isGroup: false,
                familyKey: 'TmScaleFixes',
                chatName: '主档 - 2026-10-30@14h12m34s093ms',
                header: makeHeader(`sf-m-${f}`),
                body: mainBody.slice(),
                integrity: `sf-m-${f}`,
                mutationHint: { kind: 'append', startIndex: f },
            });
        }
        await flushTimelineQueue(owner.handle);

        // 新建独立 checkpoint 分支（时间戳最新），验证不会抢占主线的 isCurrent
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'TmScaleFixes',
            chatName: '独立存档点分支',
            header: makeHeader('sf-cp-branch'),
            body: [...base3, makeMsg(3, '独立存档点第 4 楼', { is_user: false })],
            integrity: 'sf-cp-branch',
            opReason: 'checkpoint',
            isCheckpoint: true,
            label: '独立存档',
        });
        await flushTimelineQueue(owner.handle);

        const { dbPath } = resolveTargetDbPath(owner, { isGroup: false, familyKey: 'TmScaleFixes' });
        const db = await openTimelineDb(dbPath, { createIfMissing: false });
        const index = buildTimeMachineIndex(db);

        // 1) 主线仍为 isCurrent，不被新建的 checkpoint 分支抢占
        const currentTrack = index.tracks.find((t) => t.isCurrent);
        assert.ok(currentTrack);
        assert.equal(currentTrack.totalFloors, 91, '新建 checkpoint 分支不应抢占主线 isCurrent');

        const branch1Track = index.tracks.find((t) => t.chatName.includes('Branch #1'));
        const swipeBranchTrack = index.tracks.find((t) => t.chatName.includes('Swipe支线'));
        assert.ok(branch1Track, '应包含 Branch #1 轨道');
        assert.ok(branch1Track.label.includes('Branch #1'), `轨道标签应保留 Branch #1，实际: ${branch1Track.label}`);
        assert.ok(swipeBranchTrack, '应包含 Swipe 续聊分支轨道');

        // 2) 主线已有 88 个后续提交，查询第 4 楼 versions 仍必含早期 Branch #1（Time Machine + Mindmap 双验）
        const win4 = resolveSnapshotWindowFromDb(db, {
            headCommitId: currentTrack.headCommitId,
            targetFloor: 4,
            limit: 4,
            includeVersions: true,
        });
        assert.ok(
            win4.versions.some((v) => v.trackHeadCommitId === branch1Track.headCommitId && v.label.includes('Branch #1')),
            `88 个后续提交后第 4 楼 versions 仍应包含早期 Branch #1，实际: ${JSON.stringify(win4.versions.map((v) => v.label))}`,
        );
        const mmPrev4 = resolveFloorSnapshotFromDb(db, {
            headCommitId: currentTrack.headCommitId,
            targetFloor: 4,
            contextRadius: 1,
        });
        assert.ok(
            mmPrev4.versions.some((v) => v.label.includes('Branch #1')),
            `Mindmap 第 4 楼 versions 也应包含早期 Branch #1，实际: ${JSON.stringify(mmPrev4.versions.map((v) => v.label))}`,
        );

        // 3) 查询第 3 楼 versions，从旧 swipe 1 续聊出去的 Swipe支线 不得被当前轨 swipes[] 文本去重吞掉
        const win3 = resolveSnapshotWindowFromDb(db, {
            headCommitId: currentTrack.headCommitId,
            targetFloor: 3,
            limit: 3,
            includeVersions: true,
        });
        assert.ok(
            win3.versions.some((v) => v.trackHeadCommitId === swipeBranchTrack.headCommitId),
            `从旧 swipe 续聊的平行分支不应被 seenVersionContent 吞掉，实际: ${JSON.stringify(win3.versions.map((v) => ({ label: v.label, track: v.trackHeadCommitId })))}`,
        );

        // 4) 极端情况：> 240 个 isKey（例如 260 个 checkpoint/key 节点）在 280 楼长档上，必须保底保留 floor=1 与 floor=totalFloors 且严格 <= 240
        await setTargetBackupEnabled(owner, { isGroup: false, familyKey: 'TmKeyOverflow', enabled: true });
        const body280 = [];
        for (let i = 0; i < 280; i++) {
            body280.push(makeMsg(i, `超密关键点第 ${i + 1} 楼`, { is_user: i % 2 === 0 }));
        }
        scheduleTimelineSnapshot(owner, {
            kind: 'save',
            isGroup: false,
            familyKey: 'TmKeyOverflow',
            chatName: 'dense-keys',
            header: makeHeader('dk-280'),
            body: body280,
            integrity: 'dk-280',
        });
        await flushTimelineQueue(owner.handle);

        const { dbPath: dkDbPath } = resolveTargetDbPath(owner, { isGroup: false, familyKey: 'TmKeyOverflow' });
        const dkDb = await openTimelineDb(dkDbPath, { createIfMissing: false });
        const dkHead = dkDb.get('SELECT id FROM commits ORDER BY created_at DESC, rowid DESC LIMIT 1');
        // 直接写入 260 个覆盖 2..261 楼的 checkpoint 制造 keyTicks.length > 240 的极端场景
        dkDb.transaction(() => {
            for (let fl = 2; fl <= 261; fl++) {
                dkDb.run(
                    `INSERT INTO checkpoints (id, commit_id, floor_index, name, note, created_at)
                     VALUES (?, ?, ?, ?, '', ?)`,
                    `cp_${fl}`,
                    dkHead.id,
                    fl - 1,
                    `存档_${fl}`,
                    Date.now() + fl,
                );
            }
        });

        const dkIndex = buildTimeMachineIndex(dkDb);
        const dkTrack = dkIndex.tracks[0];
        assert.equal(dkTrack.totalFloors, 280);
        assert.ok(dkTrack.snapshots.length <= 240, `超 240 关键点时仍须严格 <= 240，实际 ${dkTrack.snapshots.length}`);
        assert.equal(dkTrack.snapshots[0].floor, 1, '必须保底保留第 1 楼');
        assert.equal(dkTrack.snapshots[dkTrack.snapshots.length - 1].floor, 280, '必须保底保留末楼 head (280)');
    });
});
