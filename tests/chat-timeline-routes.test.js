import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll as after, beforeAll as before, test } from '@jest/globals';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { unzipSync, strFromU8 } from 'fflate';

import { getConfigEnvKeys, setConfigFilePath } from '../src/util.js';

const BACKUP_ENV_KEYS = [
    ...getConfigEnvKeys('backups.chat.enabled'),
    ...getConfigEnvKeys('backups.chat.checkIntegrity'),
    ...getConfigEnvKeys('backups.chat.maxTotalBackups'),
    ...getConfigEnvKeys('backups.chat.throttleInterval'),
    ...getConfigEnvKeys('backups.common.numberOfBackups'),
];

let tempRoot;
let server;
let baseUrl;
let owner;
const dirsByHandle = new Map();
const savedEnv = Object.fromEntries(BACKUP_ENV_KEYS.map(k => [k, process.env[k]]));

// 延迟到 before() 设置 configPath 后再动态导入，避免模块顶层读取未初始化配置报错
let flushChatBackups;
let invalidateRecentChatIndex;
let appendMessages;
let deleteChat;
let extractMetadataPatchHint;
let extractPatchMutationHint;
let getChat;
let getChatState;
let patchChatState;
let patchMessages;
let patchMetadata;
let renameChat;
let saveChat;
let setChatState;
let closeAllTimelineDbs;
let flushTimelineQueue;
let reconstructCommit;
let resetTimelineRuntimeStateForTests;
let chatsRouter;
let chatTimelineRouter;
let EVENT_NAMES;
let serverEvents;
let getGroupRepo;
let getStorageEngine;
let initStorage;
let isGatedPath;

function makeOwner(handle) {
    const userRoot = path.join(tempRoot, handle);
    const directories = {
        root: userRoot,
        chats: path.join(userRoot, 'chats'),
        groupChats: path.join(userRoot, 'group chats'),
        groups: path.join(userRoot, 'groups'),
        backups: path.join(userRoot, 'backups'),
        states: path.join(userRoot, 'states'),
        characters: path.join(userRoot, 'characters'),
    };
    for (const dir of Object.values(directories)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    dirsByHandle.set(handle, directories);
    return { handle, directories };
}

async function postJson(routePath, body, headers = {}) {
    const response = await fetch(`${baseUrl}${routePath}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...headers,
        },
        body: JSON.stringify(body ?? {}),
    });
    const text = await response.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        // non-JSON response
    }
    return { status: response.status, headers: response.headers, text, json };
}

async function postBinary(routePath, body) {
    const response = await fetch(`${baseUrl}${routePath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
    });
    const buf = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, buf };
}

before(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-tl-routes-'));
    const cfgPath = path.join(tempRoot, 'config.yaml');
    fs.writeFileSync(cfgPath, [
        'backups:',
        '  common:',
        '    numberOfBackups: 5',
        '  chat:',
        '    enabled: true',
        '    checkIntegrity: true',
        '    throttleInterval: 0',
        '    maxTotalBackups: -1',
    ].join('\n'), 'utf8');
    setConfigFilePath(cfgPath);

    process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'true';
    process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
    process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';
    process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '5';

    ({ flushChatBackups } = await import('../src/chats/backups.js'));
    ({ invalidateRecentChatIndex } = await import('../src/chats/recent-index.js'));
    ({
        appendMessages,
        deleteChat,
        getChat,
        getChatState,
        patchChatState,
        patchMessages,
        patchMetadata,
        renameChat,
        saveChat,
        setChatState,
    } = await import('../src/chats/service.js'));
    ({
        extractMetadataPatchHint,
        extractPatchMutationHint,
    } = await import('../src/chats/timeline/chat-helpers.js'));
    ({
        closeAllTimelineDbs,
        flushTimelineQueue,
        reconstructCommit,
        resetTimelineRuntimeStateForTests,
    } = await import('../src/chats/timeline/index.js'));
    ({ router: chatsRouter } = await import('../src/endpoints/chats.js'));
    ({ router: chatTimelineRouter } = await import('../src/endpoints/chat-timeline.js'));
    ({ EVENT_NAMES, serverEvents } = await import('../src/server-events.js'));
    ({ getGroupRepo, getStorageEngine, initStorage } = await import('../src/storage/index.js'));
    ({ isGatedPath } = await import('../src/sync/in-progress-gate.js'));

    owner = makeOwner('tester');
    await initStorage({
        mode: 'fs',
        directoriesByHandle: (h) => {
            const dirs = dirsByHandle.get(h);
            if (!dirs) throw new Error(`Unknown handle: ${h}`);
            return dirs;
        },
    });

    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use((req, _res, next) => {
        req.user = {
            profile: { handle: owner.handle },
            directories: owner.directories,
        };
        next();
    });
    app.use('/api/chats', chatsRouter);
    app.use('/api/chat-timeline', chatTimelineRouter);

    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            baseUrl = `http://127.0.0.1:${addr.port}`;
            resolve();
        });
    });
});

after(async () => {
    if (flushTimelineQueue) await flushTimelineQueue();
    if (closeAllTimelineDbs) closeAllTimelineDbs();
    if (resetTimelineRuntimeStateForTests) resetTimelineRuntimeStateForTests();
    if (flushChatBackups && owner) flushChatBackups(owner.directories.backups);
    if (invalidateRecentChatIndex && owner) await invalidateRecentChatIndex(owner);
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    const engine = getStorageEngine ? getStorageEngine() : null;
    if (engine && typeof engine.close === 'function') {
        await engine.close();
    }
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    if (tempRoot) {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('原生 backups 节流惰性序列化：被丢弃的中间调用不执行 JSON.stringify', async () => {
    process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '60000';
    try {
        const target = { charDir: 'LazyChar', name: 'lazy-1' };
        let toJsonCount = 0;
        const makeMsg = (text) => ({
            name: 'LazyChar',
            is_user: false,
            is_system: false,
            mes: text,
            toJSON() {
                toJsonCount += 1;
                return { name: 'LazyChar', is_user: false, is_system: false, mes: text };
            },
        });

        await saveChat(owner, target, {
            chatData: [
                { user_name: 'User', character_name: 'LazyChar', chat_metadata: {} },
                makeMsg('first'),
            ],
            force: true,
        });
        const countAfterLeading = toJsonCount;
        // 节流窗口内连续 3 次保存：主文件 repo.save 会各序列化 1 次，但原生备份不应再额外执行全量 JSON.stringify
        for (let i = 0; i < 3; i++) {
            await saveChat(owner, target, {
                chatData: [
                    { user_name: 'User', character_name: 'LazyChar', chat_metadata: {} },
                    makeMsg(`dropped-${i}`),
                ],
                force: true,
            });
        }
        assert.equal(toJsonCount - countAfterLeading, 3);
        flushChatBackups(owner.directories.backups);
    } finally {
        process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
        for (const f of fs.readdirSync(owner.directories.backups)) {
            fs.rmSync(path.join(owner.directories.backups, f), { force: true });
        }
    }
});

test('策略、按卡开关短路原生备份、OpReason 透传、meta 二级路径提示与 CHAT_MUTATED 事件', async () => {
    const mutatedEvents = [];
    const onMutated = (ev) => mutatedEvents.push(ev);
    serverEvents.on(EVENT_NAMES.CHAT_MUTATED, onMutated);

    try {
        // 1. 读取/更新全局策略
        const policyRes = await postJson('/api/chat-timeline/policy/get', {});
        assert.equal(policyRes.status, 200);
        assert.equal(policyRes.json.policy.defaultMode, 'whitelist');

        const updatePolicyRes = await postJson('/api/chat-timeline/policy/update', {
            branchDisplayMode: 'smart',
        });
        assert.equal(updatePolicyRes.status, 200);
        assert.equal(updatePolicyRes.json.policy.branchDisplayMode, 'smart');

        // 2. 开启单卡时间线备份
        const toggleRes = await postJson('/api/chat-timeline/target/toggle', {
            isGroup: false,
            avatarUrl: 'Alice.png',
            enabled: true,
        });
        assert.equal(toggleRes.status, 200);
        assert.equal(toggleRes.json.status.enabled, true);

        for (const f of fs.readdirSync(owner.directories.backups)) {
            fs.rmSync(path.join(owner.directories.backups, f), { force: true });
        }

        // 3. 通过 HTTP /api/chats/save + /append 写入并校验白名单头透传
        const saveRes = await postJson('/api/chats/save', {
            avatar_url: 'Alice.png',
            file_name: 'main-chat.jsonl',
            force: true,
            chat: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: { LWB_SNAP: { 0: { ok: 1 } } } },
                { name: 'User', is_user: true, is_system: false, mes: '你好 Alice' },
            ],
        }, {
            'X-Luker-Op-Reason': 'user_send',
            'X-Luker-Op-Turn-Id': 'turn-001',
        });
        assert.equal(saveRes.status, 200);

        // 非法 OpReason 应被白名单清洗为空字符串而不报错
        const appendRes = await postJson('/api/chats/append', {
            avatar_url: 'Alice.png',
            file_name: 'main-chat.jsonl',
            integrity: saveRes.json.integrity,
            messages: [
                { name: 'Alice', is_user: false, is_system: false, mes: '你好，旅行者！', swipes: ['你好，旅行者！'], swipe_id: 0 },
            ],
        }, {
            'X-Luker-Op-Reason': 'malicious<script>',
            'X-Luker-Op-Turn-Id': 'turn-002',
        });
        assert.equal(appendRes.status, 200);

        // 二级 metadata patch 应正常落盘而不影响后续写入
        const metaPatchRes = await patchMetadata(owner, { charDir: 'Alice', name: 'main-chat' }, {
            operations: [{ op: 'add', path: '/LWB_SNAP/1', value: { ok: 2 } }],
            integrity: appendRes.json.integrity,
            opReason: 'state_backfill',
        });
        assert.equal(metaPatchRes.applied, 1);

        // 写入 sidecar，验证不会触发原生备份且同步进入时间线
        await setChatState(owner, { charDir: 'Alice', name: 'main-chat' }, {
            namespace: 'memory_graph',
            data: { cursor: 2, nodes: ['n1'] },
            syncGate: false,
        });
        await patchChatState(owner, { charDir: 'Alice', name: 'main-chat' }, {
            namespace: 'memory_graph',
            operations: [{ op: 'replace', path: '/cursor', value: 3 }],
            syncGate: false,
        });

        flushChatBackups(owner.directories.backups);
        assert.equal(fs.readdirSync(owner.directories.backups).length, 0);

        await flushTimelineQueue(owner.handle);

        const graphRes = await postJson('/api/chat-timeline/graph', {
            isGroup: false,
            avatarUrl: 'Alice.png',
            chatName: 'main-chat',
            includeStateUpdates: true,
        });
        assert.equal(graphRes.status, 200);
        assert.ok(graphRes.json.commits.length >= 2);
        assert.equal(mutatedEvents.some(e => e.opReason === 'user_send' && e.opTurnId === 'turn-001'), true);
        assert.equal(mutatedEvents.some(e => e.opReason === '' && e.opTurnId === 'turn-002'), true);
    } finally {
        serverEvents.off(EVENT_NAMES.CHAT_MUTATED, onMutated);
    }
});

test('Regenerate 配对、检查点、原地回滚（含 409 OCC / pre_restore / 零冗余 Sidecar 同步）、恢复新档与导出 ZIP/JSONL', async () => {
    const avatarUrl = 'Bob.png';
    const chatName = 'story-1';

    await postJson('/api/chat-timeline/target/toggle', {
        isGroup: false,
        avatarUrl,
        enabled: true,
    });

    // F0 + F1
    const s1 = await saveChat(owner, { charDir: 'Bob', name: chatName }, {
        chatData: [
            { user_name: 'User', character_name: 'Bob', chat_metadata: {} },
            { name: 'User', is_user: true, is_system: false, mes: '开场问题' },
            { name: 'Bob', is_user: false, is_system: false, mes: '第一版回答', swipes: ['第一版回答'], swipe_id: 0 },
        ],
        force: true,
        opReason: 'ai_reply',
    });
    await setChatState(owner, { charDir: 'Bob', name: chatName }, {
        namespace: 'floor_state',
        data: { floor: 1, hp: 100 },
        syncGate: false,
    });

    // 打手动快照检查点
    const snapRes = await postJson('/api/chat-timeline/snapshot', {
        isGroup: false,
        avatarUrl,
        chatName,
        isCheckpoint: true,
        label: '第一版检查点',
        note: '保存第一版回答与 hp=100',
    });
    assert.equal(snapRes.status, 200);
    const checkpointCommitId = snapRes.json.commitId;
    assert.ok(checkpointCommitId);

    // 模拟 Regenerate：先 patch remove /1，再 append 新回答
    const p1 = await patchMessages(owner, { charDir: 'Bob', name: chatName }, {
        operations: [{ op: 'remove', path: '/1' }],
        integrity: s1.integrity,
        opReason: 'regen_remove',
        opTurnId: 'regen-turn-1',
    });
    const a1 = await appendMessages(owner, { charDir: 'Bob', name: chatName }, {
        messages: [{ name: 'Bob', is_user: false, is_system: false, mes: '第二版回答（新分支）', swipes: ['第二版回答（新分支）'], swipe_id: 0 }],
        integrity: p1.integrity,
        opReason: 'regen_reply',
        opTurnId: 'regen-turn-1',
    });

    // 新增一个未来 sidecar + 修改现有 sidecar
    await setChatState(owner, { charDir: 'Bob', name: chatName }, {
        namespace: 'floor_state',
        data: { floor: 2, hp: 50 },
        syncGate: false,
    });
    await setChatState(owner, { charDir: 'Bob', name: chatName }, {
        namespace: 'future_only',
        data: { temp: true },
        syncGate: false,
    });

    await flushTimelineQueue(owner.handle);

    const graphRes = await postJson('/api/chat-timeline/graph', {
        isGroup: false,
        avatarUrl,
        chatName,
        mode: 'smart',
    });
    assert.equal(graphRes.status, 200);
    assert.ok(graphRes.json.branches.length >= 2, 'Regenerate 应在智能模式下形成可见分支');

    const headCommitId = graphRes.json.commits.at(-1).id;
    assert.ok(headCommitId);

    // 测试 /commit/detail 与 /commit/diff
    const detailRes = await postJson('/api/chat-timeline/commit/detail', {
        isGroup: false,
        avatarUrl,
        chatName,
        commitId: checkpointCommitId,
    });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.json.floorCount, 2);

    const diffRes = await postJson('/api/chat-timeline/commit/diff', {
        isGroup: false,
        avatarUrl,
        chatName,
        fromCommitId: checkpointCommitId,
        toCommitId: headCommitId,
    });
    assert.equal(diffRes.status, 200);
    assert.ok(diffRes.json.floorDiffs.length > 0);

    // 测试 /export jsonl 与 zip
    const jsonlRes = await postBinary('/api/chat-timeline/export', {
        isGroup: false,
        avatarUrl,
        chatName,
        commitId: checkpointCommitId,
        format: 'jsonl',
    });
    assert.equal(jsonlRes.status, 200);
    assert.ok(jsonlRes.buf.toString('utf8').includes('第一版回答'));

    const zipRes = await postBinary('/api/chat-timeline/export', {
        isGroup: false,
        avatarUrl,
        chatName,
        commitId: checkpointCommitId,
        format: 'zip',
    });
    assert.equal(zipRes.status, 200);
    const unzipped = unzipSync(zipRes.buf);
    assert.ok(unzipped['chat.jsonl']);
    assert.ok(unzipped['manifest.json']);
    assert.ok(unzipped['sidecars/floor_state.json']);
    assert.equal(JSON.parse(strFromU8(unzipped['sidecars/floor_state.json'])).hp, 100);

    // 测试 /restore/new
    const restoreNewRes = await postJson('/api/chat-timeline/restore/new', {
        isGroup: false,
        avatarUrl,
        chatName,
        commitId: checkpointCommitId,
    });
    assert.equal(restoreNewRes.status, 200);
    assert.equal(restoreNewRes.json.floorCount, 2);
    assert.equal(restoreNewRes.json.sidecarCount, 1);
    const restoredNewState = await getChatState(owner, { charDir: 'Bob', name: restoreNewRes.json.fileId }, 'floor_state');
    assert.equal(restoredNewState.hp, 100);

    // 测试 /restore/in-place：409 冲突拦截
    const conflictRes = await postJson('/api/chat-timeline/restore/in-place', {
        isGroup: false,
        avatarUrl,
        chatName,
        commitId: checkpointCommitId,
        expectedIntegrity: 'wrong-integrity-slug',
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json.error, 'integrity');

    // 记录回滚前提交数（包含 state_update）
    const beforeRestoreGraph = await postJson('/api/chat-timeline/graph', {
        isGroup: false,
        avatarUrl,
        chatName,
        includeStateUpdates: true,
    });
    const commitCountBeforeRestore = beforeRestoreGraph.json.commits.length;

    // 测试 /restore/in-place：正常回滚 + pre_restore 安全点 + sidecar 精确同步（无多余 state_change 提交）
    const restoreInPlaceRes = await postJson('/api/chat-timeline/restore/in-place', {
        isGroup: false,
        avatarUrl,
        chatName,
        commitId: checkpointCommitId,
        expectedIntegrity: a1.integrity,
    });
    assert.equal(restoreInPlaceRes.status, 200);
    assert.equal(restoreInPlaceRes.json.ok, true);
    assert.equal(restoreInPlaceRes.json.floorCount, 2);
    assert.ok(restoreInPlaceRes.json.safetyCommitId);
    assert.equal(restoreInPlaceRes.json.restoredSidecarCount, 1);
    assert.equal(restoreInPlaceRes.json.removedSidecarCount, 1);
    assert.ok(Array.isArray(restoreInPlaceRes.json.externalWarnings));

    const afterRestoreGraph = await postJson('/api/chat-timeline/graph', {
        isGroup: false,
        avatarUrl,
        chatName,
        includeStateUpdates: true,
    });
    // pre_restore + restore_in_place 至多新增 2 条提交（绝不应产生多余 state_change）
    assert.equal(afterRestoreGraph.json.commits.length - commitCountBeforeRestore, 2);
    const preRestoreNode = afterRestoreGraph.json.commits.find(c => c.id === restoreInPlaceRes.json.safetyCommitId);
    assert.equal(preRestoreNode?.opReason, 'pre_restore');
    assert.equal(preRestoreNode?.pinned, true);

    const chatAfterRestore = await getChat(owner, { charDir: 'Bob', name: chatName });
    assert.equal(chatAfterRestore.body[1].mes, '第一版回答');
    assert.equal((await getChatState(owner, { charDir: 'Bob', name: chatName }, 'floor_state')).hp, 100);
    assert.equal(await getChatState(owner, { charDir: 'Bob', name: chatName }, 'future_only'), null);

    // 测试 renameChat / deleteChat / gc / target/delete
    await renameChat(owner, { isGroup: false, charDir: 'Bob', originalName: chatName, renamedName: 'story-1-renamed' });
    await deleteChat(owner, { isGroup: false, charDir: 'Bob', name: 'story-1-renamed' });
    await flushTimelineQueue(owner.handle);

    const gcRes = await postJson('/api/chat-timeline/gc', {
        isGroup: false,
        avatarUrl,
        aggressive: true,
    });
    assert.equal(gcRes.status, 200);

    const delTlRes = await postJson('/api/chat-timeline/target/delete', {
        isGroup: false,
        avatarUrl,
        softDelete: true,
    });
    assert.equal(delTlRes.status, 200);
});

test('群聊父群组归属解析与恢复新档自动回写 GroupRepo.chats', async () => {
    const parentGroupId = 'grp-family-1';
    const sessionId = 'grp-session-a';
    await getGroupRepo().save(owner.handle, parentGroupId, {
        id: parentGroupId,
        name: 'Test Group',
        chats: [sessionId],
        chat_id: sessionId,
    });

    await postJson('/api/chat-timeline/target/toggle', {
        isGroup: true,
        groupId: parentGroupId,
        enabled: true,
    });

    const gSave = await postJson('/api/chats/group/save', {
        id: sessionId,
        force: true,
        chat: [
            { user_name: 'User', character_name: 'Group', chat_metadata: {} },
            { name: 'MemberA', is_user: false, is_system: false, mes: '群聊首条' },
        ],
    });
    assert.equal(gSave.status, 200);
    await flushTimelineQueue(owner.handle);

    const gGraph = await postJson('/api/chat-timeline/graph', {
        isGroup: true,
        groupId: parentGroupId,
    });
    assert.equal(gGraph.status, 200);
    assert.ok(gGraph.json.commits.length >= 1);

    const commitId = gGraph.json.commits.at(-1).id;
    const gRestoreNew = await postJson('/api/chat-timeline/restore/new', {
        isGroup: true,
        groupId: parentGroupId,
        commitId,
    });
    assert.equal(gRestoreNew.status, 200);
    const updatedGroup = await getGroupRepo().get(owner.handle, parentGroupId);
    assert.ok(updatedGroup.chats.includes(gRestoreNew.json.fileId));
});

test('extractMetadataPatchHint 与 extractPatchMutationHint 混合根键替换+子键修改及 move/copy 不污染二级 CAS', async () => {
    // 1. 直接验证提示提取器：根键操作 + 子键操作混合、chatMetadata 顶层覆盖、以及 RFC 6902 move/copy 的 op.from
    const metaHintMixed = extractMetadataPatchHint([
        { op: 'replace', path: '/LWB_SNAP', value: { 0: 1 } },
        { op: 'add', path: '/LWB_SNAP/2', value: { 2: 3 } },
        { op: 'replace', path: '/other/sub', value: 1 },
    ]);
    assert.equal(metaHintMixed.kind, 'meta');
    assert.deepEqual(metaHintMixed.changedMetaSubKeys, { other: ['sub'] });

    const metaHintMoveCopy = extractMetadataPatchHint([
        { op: 'move', from: '/LWB_SNAP/0', path: '/LWB_SNAP/99' },
        { op: 'copy', from: '/variables/a', path: '/variables/b' },
    ]);
    assert.deepEqual(metaHintMoveCopy.changedMetaSubKeys, {
        LWB_SNAP: ['99', '0'],
        variables: ['b', 'a'],
    });

    const patchHintMixed = extractPatchMutationHint([
        { op: 'replace', path: '/header/chat_metadata/LWB_SNAP/2', value: { v: 2 } },
        { op: 'move', from: '/header/chat_metadata/other/a', path: '/header/chat_metadata/other/b' },
        { op: 'replace', path: '/0/mes', value: 'hi' },
    ], { LWB_SNAP: { 5: { v: 500 } } });
    assert.equal(patchHintMixed.kind, 'patch');
    assert.deepEqual(patchHintMixed.changedMetaSubKeys, { other: ['b', 'a'] });

    // 2. 端到端写入 + 重构还原验证（含 >=16 二级键触发二级 CAS）
    const avatarUrl = 'MetaHintChar.png';
    const charDir = 'MetaHintChar';
    const chatName = 'meta-hint-case';

    await postJson('/api/chat-timeline/target/toggle', {
        isGroup: false,
        avatarUrl,
        enabled: true,
    });

    const initialSnap = {};
    for (let i = 0; i < 20; i++) {
        initialSnap[String(i)] = { v: i };
    }

    const s0 = await saveChat(owner, { charDir, name: chatName }, {
        chatData: [
            { user_name: 'User', character_name: charDir, chat_metadata: { LWB_SNAP: initialSnap } },
            { name: 'User', is_user: true, is_system: false, mes: 'hello' },
        ],
        force: true,
    });

    // patchMetadata 同时含根键 /LWB_SNAP 替换 + 子键 /LWB_SNAP/2 修改：不能丢弃根键替换
    const m1 = await patchMetadata(owner, { charDir, name: chatName }, {
        operations: [
            { op: 'replace', path: '/LWB_SNAP', value: { 0: { v: 100 }, 1: { v: 101 } } },
            { op: 'add', path: '/LWB_SNAP/2', value: { v: 102 } },
        ],
        integrity: s0.integrity,
        opReason: 'state_backfill',
    });

    // patchMessages 同时传 chatMetadata.LWB_SNAP 顶层覆盖 + 正文替换
    const p1 = await patchMessages(owner, { charDir, name: chatName }, {
        operations: [
            { op: 'replace', path: '/0/mes', value: 'hello updated' },
        ],
        chatMetadata: { LWB_SNAP: { 5: { v: 500 }, 6: { v: 600 } } },
        integrity: m1.integrity,
        opReason: 'edit',
    });
    assert.ok(p1.integrity);

    await flushTimelineQueue(owner.handle);
    const graphRes = await postJson('/api/chat-timeline/graph', {
        isGroup: false,
        avatarUrl,
        chatName,
        includeStateUpdates: true,
    });
    assert.equal(graphRes.status, 200);

    const commits = graphRes.json.commits;
    const cM1 = commits.find(c => c.integrity === m1.integrity);
    const cP1 = commits.find(c => c.integrity === p1.integrity);
    assert.ok(cM1);
    assert.ok(cP1);

    // 验证 m1 还原后没有残留旧的 3..19 键
    const r1 = await reconstructCommit(owner, { isGroup: false, familyKey: charDir, commitId: cM1.id });
    assert.deepEqual(r1.header.chat_metadata.LWB_SNAP, { 0: { v: 100 }, 1: { v: 101 }, 2: { v: 102 } });

    // 验证 p1 还原后 chatMetadata 整键替换生效
    const r2 = await reconstructCommit(owner, { isGroup: false, familyKey: charDir, commitId: cP1.id });
    assert.deepEqual(r2.header.chat_metadata.LWB_SNAP, { 5: { v: 500 }, 6: { v: 600 } });
    assert.equal(r2.body[0].mes, 'hello updated');
});

test('POST /api/chat-timeline/export-db 热导一致 SQLite 单库灾备（含不存在返回 404）', async () => {
    // 1. 库不存在时返回 404
    const missingRes = await postJson('/api/chat-timeline/export-db', {
        isGroup: false,
        avatarUrl: 'MissingDbChar.png',
    });
    assert.equal(missingRes.status, 404);

    // 2. 开启并落盘后返回可用 SQLite 文件流
    await postJson('/api/chat-timeline/target/toggle', {
        isGroup: false,
        avatarUrl: 'ExportDbChar.png',
        enabled: true,
    });
    await saveChat(owner, { charDir: 'ExportDbChar', name: 'db-chat-1' }, {
        chatData: [
            { user_name: 'User', character_name: 'ExportDbChar', chat_metadata: {} },
            { name: 'User', is_user: true, is_system: false, mes: 'export db test' },
        ],
        force: true,
    });
    await flushTimelineQueue(owner.handle);

    const dbRes = await postBinary('/api/chat-timeline/export-db', {
        isGroup: false,
        avatarUrl: 'ExportDbChar.png',
    });
    assert.equal(dbRes.status, 200);
    assert.ok(String(dbRes.headers.get('content-type') || '').includes('application/x-sqlite3'));
    assert.ok(String(dbRes.headers.get('content-disposition') || '').includes('.sqlite'));
    assert.equal(
        dbRes.buf.subarray(0, 16).equals(Buffer.from('SQLite format 3\0', 'latin1')),
        true,
    );

    const verifyPath = path.join(tempRoot, 'exported-verify.sqlite');
    fs.writeFileSync(verifyPath, dbRes.buf);
    const db = new DatabaseSync(verifyPath, { readOnly: true });
    try {
        const row = db.prepare('SELECT count(*) AS cnt FROM commits').get();
        assert.ok(Number(row.cnt) >= 1);
    } finally {
        db.close();
    }
});

test('POST /mindmap /floor/preview 及按 targetFloor+targetSwipeId 创建检查点/恢复/导出', async () => {
    const avatarUrl = 'FloorRestoreChar.png';
    const charDir = 'FloorRestoreChar';
    const chatName = 'floor-restore-chat';

    await postJson('/api/chat-timeline/target/toggle', {
        isGroup: false,
        avatarUrl,
        enabled: true,
    });

    const header = { user_name: 'User', character_name: charDir, chat_metadata: {} };
    const f1 = { name: 'User', is_user: true, is_system: false, mes: 'floor 1' };
    const f2v1 = {
        name: charDir,
        is_user: false,
        is_system: false,
        mes: 'floor 2 v1',
        swipes: ['floor 2 v1', 'floor 2 v2'],
        swipe_id: 0,
    };
    const f3 = { name: 'User', is_user: true, is_system: false, mes: 'floor 3' };

    const s1 = await saveChat(owner, { charDir, name: chatName }, {
        chatData: [header, f1],
        force: true,
        opReason: 'send',
    });
    const s2 = await saveChat(owner, { charDir, name: chatName }, {
        chatData: [header, f1, f2v1],
        integrity: s1.integrity,
        opReason: 'send',
    });
    const s3 = await saveChat(owner, { charDir, name: chatName }, {
        chatData: [header, f1, f2v1, f3],
        integrity: s2.integrity,
        opReason: 'send',
    });
    assert.ok(s3.integrity);

    await flushTimelineQueue(owner.handle);

    const mindmapRes = await postJson('/api/chat-timeline/mindmap', {
        isGroup: false,
        avatarUrl,
    });
    assert.equal(mindmapRes.status, 200);
    assert.ok(Array.isArray(mindmapRes.json.roots));
    assert.ok(Array.isArray(mindmapRes.json.nodes));
    assert.ok(Array.isArray(mindmapRes.json.edges));
    assert.ok(mindmapRes.json.stats && typeof mindmapRes.json.stats === 'object');
    assert.equal(mindmapRes.json.status?.enabled, true);

    const graphRes = await postJson('/api/chat-timeline/graph', {
        isGroup: false,
        avatarUrl,
        includeAutosave: true,
    });
    assert.equal(graphRes.status, 200);
    const c2 = graphRes.json.commits.find(c => c.integrity === s2.integrity);
    const c3 = graphRes.json.commits.find(c => c.integrity === s3.integrity);
    assert.ok(c2);
    assert.ok(c3);

    const badPreview = await postJson('/api/chat-timeline/floor/preview', {
        isGroup: false,
        avatarUrl,
        headCommitId: c3.id,
        targetFloor: 0,
    });
    assert.equal(badPreview.status, 400);

    const previewRes = await postJson('/api/chat-timeline/floor/preview', {
        isGroup: false,
        avatarUrl,
        headCommitId: c3.id,
        targetFloor: 2,
        contextRadius: 5,
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.json.targetFloor, 2);
    assert.equal(previewRes.json.totalFloors, 3);
    assert.ok(Array.isArray(previewRes.json.floors));

    const cpRes = await postJson('/api/chat-timeline/checkpoint/create', {
        isGroup: false,
        avatarUrl,
        headCommitId: c3.id,
        targetFloor: 2,
        name: 'F2 里程碑',
    });
    assert.equal(cpRes.status, 200);
    assert.equal(cpRes.json.ok, true);
    assert.equal(cpRes.json.checkpoint.commitId, c2.id);
    assert.equal(cpRes.json.checkpoint.floorIndex, 1);

    const restoreNewRes = await postJson('/api/chat-timeline/restore/new', {
        isGroup: false,
        avatarUrl,
        commitId: c3.id,
        targetFloor: 2,
        targetSwipeId: 1,
    });
    assert.equal(restoreNewRes.status, 200);
    assert.equal(restoreNewRes.json.ok, true);
    assert.equal(restoreNewRes.json.floorCount, 2);
    assert.equal(typeof restoreNewRes.json.exactStateMatch, 'boolean');
    assert.ok(restoreNewRes.json.fileId.includes('[恢复 F2 '));

    const newChat = await getChat(owner, { charDir, name: restoreNewRes.json.fileId });
    assert.equal(newChat.body.length, 2);
    assert.equal(newChat.body[1].swipe_id, 1);
    assert.equal(newChat.body[1].mes, 'floor 2 v2');

    const exportZipRes = await postBinary('/api/chat-timeline/export', {
        isGroup: false,
        avatarUrl,
        commitId: c3.id,
        targetFloor: 2,
        targetSwipeId: 1,
        format: 'zip',
    });
    assert.equal(exportZipRes.status, 200);
    assert.ok(String(exportZipRes.headers.get('content-disposition') || '').includes('_F2_'));
    const unzipped = unzipSync(exportZipRes.buf);
    const manifest = JSON.parse(strFromU8(unzipped['manifest.json']));
    assert.equal(manifest.floorCount, 2);
    const exportedLines = strFromU8(unzipped['chat.jsonl']).trim().split('\n');
    assert.equal(exportedLines.length, 3);

    const restoreInPlaceRes = await postJson('/api/chat-timeline/restore/in-place', {
        isGroup: false,
        avatarUrl,
        chatName,
        commitId: c3.id,
        targetFloor: 2,
        targetSwipeId: 1,
    });
    assert.equal(restoreInPlaceRes.status, 200);
    assert.equal(restoreInPlaceRes.json.ok, true);
    assert.equal(restoreInPlaceRes.json.floorCount, 2);
    assert.equal(typeof restoreInPlaceRes.json.exactStateMatch, 'boolean');
    assert.ok(restoreInPlaceRes.json.safetyCommitId);

    const currentChat = await getChat(owner, { charDir, name: chatName });
    assert.equal(currentChat.body.length, 2);
    assert.equal(currentChat.body[1].swipe_id, 1);
    assert.equal(currentChat.body[1].mes, 'floor 2 v2');
});

test('POST /timemachine 与 /snapshot/window 整体快照索引及分页窗口路由', async () => {
    // 1. 空目标不建空库直接返回空索引
    const emptyRes = await postJson('/api/chat-timeline/timemachine', {
        isGroup: false,
        avatarUrl: 'EmptyTimeMachineChar.png',
    });
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.json.defaultTrackId, null);
    assert.deepEqual(emptyRes.json.tracks, []);
    assert.equal(emptyRes.json.stats?.trackCount, 0);
    assert.equal(emptyRes.json.status?.enabled, false);

    // 2. 构造多分支（主线 + 存档点 + regen + 分支 + 已删保护）
    const avatarUrl = 'TimeMachineChar.png';
    const charDir = 'TimeMachineChar';
    const mainChat = 'tm-main';
    const branchChat = 'tm-cafe-branch';
    const deletedChat = 'tm-deleted-branch';

    await postJson('/api/chat-timeline/target/toggle', {
        isGroup: false,
        avatarUrl,
        enabled: true,
    });

    const header = { user_name: 'User', character_name: charDir, chat_metadata: {} };
    const f1 = { name: 'User', is_user: true, is_system: false, mes: 'tm floor 1' };
    const f2 = { name: charDir, is_user: false, is_system: false, mes: 'tm floor 2' };
    const f3 = { name: 'User', is_user: true, is_system: false, mes: 'tm floor 3' };
    const f4a = {
        name: charDir,
        is_user: false,
        is_system: false,
        mes: 'tm floor 4 a',
        swipes: ['tm floor 4 a', 'tm floor 4 b'],
        swipe_id: 0,
    };
    const f4regen = {
        name: charDir,
        is_user: false,
        is_system: false,
        mes: 'tm floor 4 regen',
        swipes: ['tm floor 4 regen'],
        swipe_id: 0,
    };
    const f3branch = { name: 'User', is_user: true, is_system: false, mes: 'tm floor 3 cafe branch' };
    const f3deleted = { name: 'User', is_user: true, is_system: false, mes: 'tm floor 3 deleted branch' };

    const s1 = await saveChat(owner, { charDir, name: mainChat }, {
        chatData: [header, f1],
        force: true,
        opReason: 'send',
    });
    const s2 = await saveChat(owner, { charDir, name: mainChat }, {
        chatData: [header, f1, f2],
        integrity: s1.integrity,
        opReason: 'send',
    });
    const s3 = await saveChat(owner, { charDir, name: mainChat }, {
        chatData: [header, f1, f2, f3],
        integrity: s2.integrity,
        opReason: 'send',
    });
    const s4 = await saveChat(owner, { charDir, name: mainChat }, {
        chatData: [header, f1, f2, f3, f4a],
        integrity: s3.integrity,
        opReason: 'send',
    });
    await saveChat(owner, { charDir, name: mainChat }, {
        chatData: [header, f1, f2, f3, f4regen],
        integrity: s4.integrity,
        opReason: 'regen',
    });
    await saveChat(owner, { charDir, name: branchChat }, {
        chatData: [header, f1, f2, f3branch],
        force: true,
        opReason: 'branch',
    });
    await saveChat(owner, { charDir, name: deletedChat }, {
        chatData: [header, f1, f2, f3deleted],
        force: true,
        opReason: 'send',
    });
    await deleteChat(owner, { charDir, name: deletedChat });
    await flushTimelineQueue(owner.handle);

    const graphRes = await postJson('/api/chat-timeline/graph', {
        isGroup: false,
        avatarUrl,
        includeAutosave: true,
    });
    assert.equal(graphRes.status, 200);
    const mainHead = graphRes.json.commits.find(c => c.chatName === mainChat && c.floorCount === 4);
    assert.ok(mainHead);

    const cpRes = await postJson('/api/chat-timeline/checkpoint/create', {
        isGroup: false,
        avatarUrl,
        headCommitId: mainHead.id,
        targetFloor: 2,
        name: 'F2 时光机节点',
    });
    assert.equal(cpRes.status, 200);

    const tmRes = await postJson('/api/chat-timeline/timemachine', {
        isGroup: false,
        avatarUrl,
    });
    assert.equal(tmRes.status, 200);
    assert.equal(tmRes.json.status?.enabled, true);
    assert.ok(tmRes.json.defaultTrackId);
    assert.ok(Array.isArray(tmRes.json.tracks));
    assert.ok(tmRes.json.tracks.length >= 3);
    assert.ok(tmRes.json.stats.checkpointCount >= 1);
    assert.ok(tmRes.json.stats.deletedCount >= 1);
    assert.ok(tmRes.json.stats.maxFloors >= 4);

    const mainTrack = tmRes.json.tracks.find(t => t.chatName === mainChat && !t.isDeleted);
    assert.ok(mainTrack);
    assert.ok(tmRes.json.tracks.some(t => t.isDeleted));

    // 3. /snapshot/window 参数校验与分页/历史精准快照测试
    const missingHead = await postJson('/api/chat-timeline/snapshot/window', {
        isGroup: false,
        avatarUrl,
    });
    assert.equal(missingHead.status, 400);

    const badFloor = await postJson('/api/chat-timeline/snapshot/window', {
        isGroup: false,
        avatarUrl,
        headCommitId: mainTrack.headCommitId,
        targetFloor: 0,
    });
    assert.equal(badFloor.status, 400);

    const badEndFloor = await postJson('/api/chat-timeline/snapshot/window', {
        isGroup: false,
        avatarUrl,
        headCommitId: mainTrack.headCommitId,
        endFloor: -1,
    });
    assert.equal(badEndFloor.status, 400);

    const defaultWin = await postJson('/api/chat-timeline/snapshot/window', {
        isGroup: false,
        avatarUrl,
        headCommitId: mainTrack.headCommitId,
    });
    assert.equal(defaultWin.status, 200);
    assert.equal(defaultWin.json.snapshot.targetFloor, 4);
    assert.equal(defaultWin.json.snapshot.totalFloors, 4);
    assert.equal(defaultWin.json.messages.length, 4);
    assert.ok(Array.isArray(defaultWin.json.versions));

    const floor2Win = await postJson('/api/chat-timeline/snapshot/window', {
        isGroup: false,
        avatarUrl,
        headCommitId: mainTrack.headCommitId,
        targetFloor: 2,
        limit: 2,
    });
    assert.equal(floor2Win.status, 200);
    assert.equal(floor2Win.json.snapshot.targetFloor, 2);
    assert.equal(floor2Win.json.snapshot.isExactCommit, true);
    assert.equal(floor2Win.json.page.startFloor, 1);
    assert.equal(floor2Win.json.page.endFloor, 2);
    assert.equal(floor2Win.json.messages.length, 2);

    const pagedUpWin = await postJson('/api/chat-timeline/snapshot/window', {
        isGroup: false,
        avatarUrl,
        headCommitId: mainTrack.headCommitId,
        targetFloor: 4,
        endFloor: 2,
        limit: 2,
        includeVersions: false,
    });
    assert.equal(pagedUpWin.status, 200);
    assert.equal(pagedUpWin.json.snapshot.targetFloor, 4);
    assert.equal(pagedUpWin.json.page.startFloor, 1);
    assert.equal(pagedUpWin.json.page.endFloor, 2);
    assert.equal(pagedUpWin.json.page.hasMoreBefore, false);
    assert.equal(pagedUpWin.json.messages.length, 2);
    assert.equal(pagedUpWin.json.messages[1].floor, 2);
    assert.deepEqual(pagedUpWin.json.versions, []);
});

test('回归校验：/gc 参数校验、未开启卡 /snapshot、中文超长名 /restore/new、404 错误码与同步写门控路由', async () => {
    // 1. 恢复路由已纳入同步写门控
    assert.equal(isGatedPath('/api/chat-timeline/restore/new'), true);
    assert.equal(isGatedPath('/api/chat-timeline/restore/in-place'), true);

    // 2. 未开启备份时手动 /snapshot 仍应强制落盘且关联 checkpoint
    const avatarDisabled = 'DisabledManualSnapChar.png';
    const charDisabled = 'DisabledManualSnapChar';
    const chatDisabled = 'manual-snap-chat';
    await saveChat(owner, { charDir: charDisabled, name: chatDisabled }, {
        chatData: [
            { user_name: 'User', character_name: charDisabled, chat_metadata: {} },
            { name: 'User', is_user: true, is_system: false, mes: 'disabled manual snap' },
        ],
        force: true,
    });
    const snapRes = await postJson('/api/chat-timeline/snapshot', {
        isGroup: false,
        avatarUrl: avatarDisabled,
        chatName: chatDisabled,
        isCheckpoint: true,
        label: '未开启手动存档',
    });
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.json.ok, true);
    assert.ok(snapRes.json.commitId);

    // 3. /gc maxBytes 参数校验
    for (const badMax of [0, -1, 1024, 'not-a-number']) {
        const badGc = await postJson('/api/chat-timeline/gc', {
            isGroup: false,
            avatarUrl: avatarDisabled,
            maxBytes: badMax,
        });
        assert.equal(badGc.status, 400);
    }

    // 4. 缺失 commit/branch 返回 404 而非 500
    const missingDetail = await postJson('/api/chat-timeline/commit/detail', {
        isGroup: false,
        avatarUrl: avatarDisabled,
        commitId: 'missing-commit-id',
    });
    assert.equal(missingDetail.status, 404);

    const missingRename = await postJson('/api/chat-timeline/branch/rename', {
        isGroup: false,
        avatarUrl: avatarDisabled,
        branchId: 'missing-branch-id',
        name: 'new-name',
    });
    assert.equal(missingRename.status, 404);

    // 5. 中文长名（自身 <=128 字节但拼恢复后缀后超 128 字节）与历史遗留 >128 字节旧档
    const avatarLong = 'LongUtf8Char.png';
    const charLong = 'LongUtf8Char';
    const nearLimitName = `${'星辰旅途超长档案'.repeat(4)}甲乙丙丁`; // 24*4 + 12 = 108 UTF-8 bytes，加 [恢复 F1 xxxx] 后超 128 字节
    const legacyOverLimitName = `${'星辰旅途超长档案'.repeat(6)}`; // 144 UTF-8 bytes 遗留旧档名
    assert.ok(Buffer.byteLength(nearLimitName, 'utf8') <= 128);
    assert.ok(Buffer.byteLength(nearLimitName, 'utf8') > 105);
    assert.ok(Buffer.byteLength(legacyOverLimitName, 'utf8') > 128);

    await postJson('/api/chat-timeline/target/toggle', {
        isGroup: false,
        avatarUrl: avatarLong,
        enabled: true,
    });
    const sLong = await saveChat(owner, { charDir: charLong, name: nearLimitName }, {
        chatData: [
            { user_name: 'User', character_name: charLong, chat_metadata: {} },
            { name: 'User', is_user: true, is_system: false, mes: 'long name message' },
        ],
        force: true,
    });
    assert.ok(sLong.integrity);

    // 只读/索引接口传历史遗留 >128 字节 chatName 不应误报 400
    await flushTimelineQueue(owner.handle);
    const tmLegacy = await postJson('/api/chat-timeline/timemachine', {
        isGroup: false,
        avatarUrl: avatarLong,
        chatName: legacyOverLimitName,
    });
    assert.equal(tmLegacy.status, 200);
    const longHead = tmLegacy.json.tracks.find(t => t.chatName === nearLimitName)?.headCommitId
        || tmLegacy.json.tracks[0]?.headCommitId;
    assert.ok(longHead);

    const restoreLongRes = await postJson('/api/chat-timeline/restore/new', {
        isGroup: false,
        avatarUrl: avatarLong,
        commitId: longHead,
    });
    assert.equal(restoreLongRes.status, 200);
    assert.equal(restoreLongRes.json.ok, true);
    assert.ok(Buffer.byteLength(restoreLongRes.json.fileId, 'utf8') <= 128);
    assert.ok(restoreLongRes.json.fileId.includes('[恢复 F1 '));
});
