// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from '@jest/globals';

// Node 25 默认启用实验性 localStorage 全局占位对象，需在导入 i18n.js 前提供 getItem 兜底
if (typeof globalThis.localStorage?.getItem !== 'function') {
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        writable: true,
        value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    });
}
if (typeof globalThis.navigator === 'undefined') {
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: { language: 'en' },
    });
}

const {
    clearPendingChatOpReason,
    consumeChatOpHeaders,
    createOpTurnId,
    getChatOpHeaders,
    normalizeChatOpReason,
    normalizeChatOpTurnId,
    peekChatOpHeaders,
    setPendingChatOpReason,
    withChatOpReason,
} = await import('../public/scripts/chat-timeline/op-reason.js');

const {
    buildRollbackPreviewSummary,
    classifyTone,
    cleanBranchDisplayName,
    cleanStoryText,
    escapeHtml,
    formatBytes,
    formatOpLabel,
    formatRelativeTime,
    formatTimestamp,
    formatTrackShortLabel,
    normalizeGraphData,
    sanitizeExcerptText,
} = await import('../public/scripts/chat-timeline/helpers.js');

const {
    computeMindmapLayout,
} = await import('../public/scripts/chat-timeline/mindmap-layout.js');

const {
    buildRulerTicks,
    computeFisheyeScale,
    formatSnapshotClock,
    mergeBoundedWindow,
    pickBackdropSnapshots,
    resolveNeighborFloor,
} = await import('../public/scripts/chat-timeline/timemachine-view.js');

test('op-reason: scoped stack survives retries and unwinds on completion or throw', async () => {
    clearPendingChatOpReason();
    assert.deepEqual(peekChatOpHeaders(), {});

    const turnId = createOpTurnId('regen');
    assert.match(turnId, /^regen_[a-z0-9]+_[a-z0-9]+$/);

    await withChatOpReason('regen_reply', turnId, async () => {
        assert.deepEqual(getChatOpHeaders(), {
            'X-Luker-Op-Reason': 'regen_reply',
            'X-Luker-Op-Turn-Id': turnId,
        });
        await Promise.resolve();
        assert.deepEqual(consumeChatOpHeaders(), {
            'X-Luker-Op-Reason': 'regen_reply',
            'X-Luker-Op-Turn-Id': turnId,
        });
    });

    assert.deepEqual(peekChatOpHeaders(), {});

    await assert.rejects(
        () => withChatOpReason('edit', async () => {
            throw new Error('boom');
        }),
        /boom/,
    );
    assert.deepEqual(peekChatOpHeaders(), {});
});

test('op-reason: pending debounced slot is consumed once and overridden by explicit scope', async () => {
    clearPendingChatOpReason();
    setPendingChatOpReason('edit_autosave');
    assert.deepEqual(peekChatOpHeaders(), { 'X-Luker-Op-Reason': 'edit_autosave' });
    assert.deepEqual(getChatOpHeaders(), { 'X-Luker-Op-Reason': 'edit_autosave' });
    assert.deepEqual(getChatOpHeaders(), {});

    setPendingChatOpReason('swipe_switch');
    await withChatOpReason('user_send', async () => {
        assert.deepEqual(getChatOpHeaders(), { 'X-Luker-Op-Reason': 'user_send' });
    });
    assert.deepEqual(getChatOpHeaders(), {});

    assert.equal(normalizeChatOpReason('bad reason!'), null);
    assert.equal(normalizeChatOpTurnId('turn-1_abc'), 'turn-1_abc');
    assert.equal(normalizeChatOpTurnId('invalid space'), null);
});

test('helpers: XSS escaping, relative times, branch cleaning, tone, and excerpts', () => {
    assert.equal(
        escapeHtml('<script>alert("x")</script>&\''),
        '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;',
    );
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1536), '1.50 KB');
    assert.equal(formatTimestamp(null), '-');
    assert.equal(formatOpLabel('regen_reply'), 'Reroll');
    assert.equal(formatOpLabel('user_send'), 'You spoke');

    const now = new Date('2026-12-07T15:30:00').getTime();
    assert.equal(formatRelativeTime(now - 20_000, now), 'Just now');
    assert.equal(formatRelativeTime(now - 5 * 60_000, now), '5m ago');
    assert.equal(formatRelativeTime(new Date('2026-12-06T21:15:00').getTime(), now), 'Yesterday 21:15');

    assert.equal(cleanBranchDisplayName('main'), 'Main story');
    assert.equal(cleanBranchDisplayName('Alice - Forest Route @21h 32m 29s 224ms.jsonl', 'Alice'), 'Forest Route');
    assert.equal(cleanBranchDisplayName('Regen #2'), 'Reroll #2');
    assert.equal(cleanBranchDisplayName('Branch #3'), 'Story branch #3');
    assert.equal(formatTrackShortLabel('Seraphina - Demo Timeline - 咖啡馆支线', 'Seraphina'), '咖啡馆支线');
    assert.equal(formatTrackShortLabel('已删 · Seraphina - Demo Timeline - 废弃夜探线', 'Seraphina'), '废弃夜探线');

    assert.equal(classifyTone({ checkpointName: 'Act 1' }), 'checkpoint');
    assert.equal(classifyTone({ opReason: 'ws_server_persisted' }, { branchKind: 'regen' }), 'regen');
    assert.equal(classifyTone({ opKind: 'branch' }, {}), 'branch');
    assert.equal(classifyTone({ opReason: 'ai_reply' }, {}), 'main');

    assert.equal(sanitizeExcerptText('  Hello\n   world  ', 8), 'Hello wo…');
});

test('helpers: normalizeGraphData handles snake_case/camelCase, swipe clusters, and rollback preview', () => {
    const normalized = normalizeGraphData({
        branches: [
            { branch_id: 'main', name: 'Main', head_commit_id: 'c2', is_active: 1 },
            { branch_id: 'regen-1', name: 'Regen #1', head_commit_id: 'c1b', is_auto: 1, branchKind: 'regen' },
        ],
        commits: [
            { commit_id: 'c0', parent_id: null, branch_id: 'main', floor_count: 1, op_reason: 'user_send', previewText: 'Opening text' },
            { commit_id: 'c1', parent_id: 'c0', branch_id: 'main', floor_count: 2, op_reason: 'ai_reply', checkpoint_name: 'Start' },
            { commit_id: 'c1b', parent_id: 'c0', branch_id: 'regen-1', floor_count: 2, op_reason: 'ws_server_persisted' },
            { commit_id: 'c2', parent_id: 'c1', branch_id: 'main', floor_count: 3, op_reason: 'user_send' },
        ],
        checkpoints: [
            { commit_id: 'c1', name: 'Start', floor_index: 1 },
        ],
        swipeClusters: [
            {
                id: 'cl-1',
                anchorCommitId: 'c1',
                items: [
                    { commitId: 'sw-1', swipeId: 0, previewText: 'Alt 1 opening' },
                    { commitId: 'sw-2', swipeId: 1, previewText: 'Alt 2 opening' },
                ],
            },
        ],
    });

    assert.equal(normalized.branches.length, 2);
    assert.equal(normalized.commits.length, 4);
    assert.equal(normalized.commits[0].summary, 'Opening text');
    assert.equal(normalized.commits[1].checkpointName, 'Start');
    assert.equal(normalized.commits[1].pinned, true);
    assert.equal(normalized.swipeClusters[0].items[0].summary, 'Alt 1 opening');

    const liveChat = [
        { name: 'User', is_user: true, mes: 'Floor 0' },
        { name: 'Bot', is_user: false, mes: 'Floor 1' },
        { name: 'User', is_user: true, mes: 'Floor 2 <script>xss</script>' },
        { name: 'Bot', is_user: false, mes: 'Floor 3 middle' },
        { name: 'User', is_user: true, mes: 'Floor 4 last' },
    ];
    const multi = buildRollbackPreviewSummary(liveChat, 2);
    assert.equal(multi.currentCount, 5);
    assert.equal(multi.targetCount, 2);
    assert.equal(multi.removedCount, 3);
    assert.equal(multi.previewItems.length, 3);
    assert.equal(multi.previewItems[1].isEllipsis, true);
    assert.equal(multi.previewItems[1].omittedCount, 1);

    const forward = buildRollbackPreviewSummary(liveChat.slice(0, 2), 5);
    assert.equal(forward.removedCount, 0);
    assert.equal(forward.previewItems.length, 0);
});

test('helpers: cleanStoryText strips thinking/UpdateVariable/style/HTML blocks cleanly and falls back safely', () => {
    const dirty = [
        '<thinking>internal plan 123</thinking>',
        '<think>hidden thought</think>',
        '<thought>deep thought</thought><cot>chain</cot><reasoning>logic</reasoning><analysis>step</analysis><scratchpad>draft</scratchpad>',
        '<UpdateVariable>{"hp":90}</UpdateVariable>',
        '<statusbar>HP 100</statusbar><memory_table>row</memory_table>',
        '<style>.x{color:red}</style><script>alert(1)</script><!-- comment -->',
        '<details><summary>meta</summary>inner</details>',
        '<p>Hello <b>world</b>!</p>\n\nNext paragraph.',
        '<thinking>unclosed tail',
    ].join('\n');

    const fullClean = cleanStoryText(dirty);
    assert.ok(!fullClean.includes('internal plan'));
    assert.ok(!fullClean.includes('hidden thought'));
    assert.ok(!fullClean.includes('deep thought'));
    assert.ok(!fullClean.includes('statusbar'));
    assert.ok(!fullClean.includes('memory_table'));
    assert.ok(!fullClean.includes('UpdateVariable'));
    assert.ok(!fullClean.includes('color:red'));
    assert.ok(!fullClean.includes('alert(1)'));
    assert.ok(!fullClean.includes('comment'));
    assert.ok(!fullClean.includes('unclosed tail'));
    assert.ok(fullClean.includes('Hello world !'));
    assert.ok(fullClean.includes('Next paragraph.'));

    // Wildcard think_* + HUD + <content> extraction
    const nyaSample = [
        '<think_nya>思考草稿~ 内心推理</think_nya>',
        '<time_format>2026-12-07</time_format>',
        '<zy_hud>HP:100</zy_hud><meow_FM>FM 98.5</meow_FM>',
        '<content>推开咖啡馆门铃，风铃轻轻作响。</content>',
    ].join('\n');
    assert.equal(cleanStoryText(nyaSample), '推开咖啡馆门铃，风铃轻轻作响。');

    // Naked closing wildcard tag + unclosed think_nya
    assert.equal(cleanStoryText('pre thought\n</think_nya>\n真正开篇。'), '真正开篇。');
    assert.equal(cleanStoryText('正文段落。<think_nya>截断中的思考草稿'), '正文段落。');

    // Naked closing tag (prefill assistant <thinking> omitted from message)
    const nakedClosing = 'Step 1 check\nStep 2 plan\n</thinking>\n\nThe manor gate creaked open.';
    assert.equal(cleanStoryText(nakedClosing), 'The manor gate creaked open.');

    // Long preset check preamble + ### 正文 marker
    const markerBody = '前置自检：确认人设、时间线与状态变量无误，长度超过四十字符的预设检查段落。\n### 正文\n夜色沉入旧港。';
    assert.equal(cleanStoryText(markerBody), '夜色沉入旧港。');

    assert.equal(cleanStoryText('<p>Alpha Beta Gamma</p>', 8), 'Alpha Be…');
    // Fallback when content only contains thinking block
    assert.equal(cleanStoryText('<thinking>only thought</thinking>', 12), '<thinking>on…');
    assert.equal(cleanStoryText('   '), '');
});

test('mindmap-layout: non-overlapping lr/tb coordinates, fork labels, deleted filter, single-linear, and multi-root virtual root', () => {
    const assertNoOverlap = (nodes, vRoot = null) => {
        const all = vRoot ? [vRoot, ...nodes] : nodes;
        for (let i = 0; i < all.length; i++) {
            for (let j = i + 1; j < all.length; j++) {
                const a = all[i];
                const b = all[j];
                const overlapX = a.x < b.x + b.width && a.x + a.width > b.x;
                const overlapY = a.y < b.y + b.height && a.y + a.height > b.y;
                assert.equal(overlapX && overlapY, false, `Nodes ${a.id} and ${b.id} overlap`);
            }
        }
    };

    const single = computeMindmapLayout({
        roots: ['seg_1'],
        nodes: [{ id: 'seg_1', parentId: null, startFloor: 1, endFloor: 51, floorCount: 51, kind: 'main', isCurrent: true }],
        edges: [],
    });
    assert.equal(single.isSingleLinear, true);
    assert.equal(single.virtualRoot, null);
    assert.equal(single.nodes[0].width, 280);

    const branched = {
        roots: ['seg_1'],
        nodes: [
            { id: 'seg_1', parentId: null, startFloor: 1, endFloor: 10, floorCount: 10, kind: 'shared' },
            { id: 'seg_2', parentId: 'seg_1', forkFloor: 11, startFloor: 11, endFloor: 51, floorCount: 41, kind: 'main', isCurrent: true },
            { id: 'seg_3', parentId: 'seg_1', forkFloor: 11, startFloor: 11, endFloor: 15, floorCount: 5, kind: 'branch' },
            { id: 'seg_4', parentId: 'seg_1', forkFloor: 11, startFloor: 11, endFloor: 12, floorCount: 2, kind: 'regen' },
            { id: 'seg_5', parentId: 'seg_2', forkFloor: 52, startFloor: 52, endFloor: 55, floorCount: 4, kind: 'deleted', isDeleted: true },
        ],
        edges: [
            { id: 'e1', source: 'seg_1', target: 'seg_2', forkFloor: 11, kind: 'main' },
            { id: 'e2', source: 'seg_1', target: 'seg_3', forkFloor: 11, kind: 'branch' },
            { id: 'e3', source: 'seg_1', target: 'seg_4', forkFloor: 11, kind: 'regen' },
            { id: 'e4', source: 'seg_2', target: 'seg_5', forkFloor: 52, kind: 'deleted' },
        ],
    };

    for (const direction of ['lr', 'tb']) {
        const layout = computeMindmapLayout(branched, { direction });
        assert.equal(layout.direction, direction);
        assert.equal(layout.isSingleLinear, false);
        assert.equal(layout.nodes.length, 5);
        assert.equal(layout.edges.length, 4);
        assertNoOverlap(layout.nodes);
        const forkEdges = layout.edges.filter(e => e.showForkLabel);
        assert.equal(forkEdges.length, 3);
        assert.ok(forkEdges.every(e => e.forkFloor === 11 && /^M .+ C .+/.test(e.path)));
    }

    const withoutDeleted = computeMindmapLayout(branched, { hideDeleted: true });
    assert.equal(withoutDeleted.nodes.length, 4);
    assert.ok(!withoutDeleted.nodes.some(n => n.id === 'seg_5'));

    const multiRoot = computeMindmapLayout({
        roots: ['r1', 'r2'],
        nodes: [
            { id: 'r1', parentId: null, startFloor: 1, endFloor: 12, floorCount: 12, kind: 'main', isCurrent: true },
            { id: 'r2', parentId: null, startFloor: 1, endFloor: 5, floorCount: 5, kind: 'branch' },
        ],
        edges: [],
    }, { direction: 'lr', rootTitle: 'Alice' });
    assert.ok(multiRoot.virtualRoot);
    assert.equal(multiRoot.virtualRoot.label, 'Alice');
    assert.equal(multiRoot.edges.length, 2);
    assertNoOverlap(multiRoot.nodes, multiRoot.virtualRoot);
});

test('timemachine-view pure helpers: ruler ticks, fisheye scale, neighbor floor, backdrop layers, and clock', () => {
    const track = {
        trackId: 'head:c5',
        headCommitId: 'c5',
        totalFloors: 5,
        snapshots: [
            { floor: 1, commitId: 'c1', kind: 'start', isKey: true, excerpt: 'Opening' },
            { floor: 2, commitId: 'c2', kind: 'normal', isKey: false, excerpt: 'Walk' },
            { floor: 3, commitId: 'c3', kind: 'checkpoint', isKey: true, checkpointName: 'Harbor', forkCount: 2, excerpt: 'Old harbor' },
            { floor: 4, commitId: 'c4', kind: 'normal', isKey: false, excerpt: 'Talk' },
            { floor: 5, commitId: 'c5', kind: 'head', isKey: true, excerpt: 'Now' },
        ],
    };

    const allTicks = buildRulerTicks(track, { mode: 'all', currentFloor: 4 });
    assert.equal(allTicks.length, 5);
    assert.equal(allTicks[2].tier, 'checkpoint');
    assert.equal(allTicks[3].tier, 'current');
    assert.equal(allTicks[3].isCurrent, true);

    const keyTicks = buildRulerTicks(track, { mode: 'key', currentFloor: 4 });
    assert.deepEqual(keyTicks.map(tk => tk.floor), [1, 3, 4, 5]);

    assert.equal(computeFisheyeScale(2, -1), 1);
    assert.equal(computeFisheyeScale(5, 5), 1.5);
    assert.equal(computeFisheyeScale(5, 5, { maxScale: 2.2 }), 2.2);
    assert.ok(computeFisheyeScale(4, 5, { radius: 3, maxScale: 2.2 }) > 1.3);
    assert.equal(computeFisheyeScale(1, 5, { radius: 3 }), 1);

    assert.equal(resolveNeighborFloor(track, 4, -1, { keyOnly: false }), 3);
    assert.equal(resolveNeighborFloor(track, 4, -1, { keyOnly: true }), 3);
    assert.equal(resolveNeighborFloor(track, 3, -1, { keyOnly: true }), 1);
    assert.equal(resolveNeighborFloor(track, 1, -1, { keyOnly: false }), null);
    assert.equal(resolveNeighborFloor(track, 5, 1, { keyOnly: false }), null);

    const ghosts = pickBackdropSnapshots(track, 5, 3);
    assert.equal(ghosts.length, 3);
    assert.deepEqual(ghosts.map(g => g.floor), [4, 3, 1]);
    assert.ok(ghosts[1].title.includes('Harbor'));

    const now = new Date('2026-12-07T15:30:00').getTime();
    const clock = formatSnapshotClock(now - 120_000, 3, 5, now);
    assert.equal(clock.dateTimeLabel, '2m ago');
    assert.equal(clock.floorLabel, '3 / 5');
    assert.ok(clock.combined.includes('3 / 5'));
});

test('timemachine-view sliding window: bounded 45 messages, bidirectional trimming, and deduplication', () => {
    const mkMsgs = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({
        floor: from + i,
        mes: `msg-${from + i}`,
    }));

    // Existing 56..100 (45 items), load older 41..55 (15 items) -> trim tail 86..100, keep 41..85
    const up = mergeBoundedWindow(mkMsgs(56, 100), mkMsgs(41, 55), 'older', 45, 100);
    assert.equal(up.messages.length, 45);
    assert.equal(up.messages[0].floor, 41);
    assert.equal(up.messages[44].floor, 85);
    assert.equal(up.addedMessages.length, 15);
    assert.deepEqual(up.droppedFloors, mkMsgs(86, 100).map(m => m.floor));
    assert.equal(up.page.startFloor, 41);
    assert.equal(up.page.endFloor, 85);
    assert.equal(up.page.hasMoreBefore, true);
    assert.equal(up.page.remainingBefore, 40);
    assert.equal(up.page.hasMoreAfter, true);
    assert.equal(up.page.remainingAfter, 15);

    // Load newer 86..100 into 41..85 -> trim head 41..55, keep 56..100
    const down = mergeBoundedWindow(up.messages, mkMsgs(86, 100), 'newer', 45, 100);
    assert.equal(down.messages.length, 45);
    assert.equal(down.messages[0].floor, 56);
    assert.equal(down.messages[44].floor, 100);
    assert.equal(down.addedMessages.length, 15);
    assert.deepEqual(down.droppedFloors, mkMsgs(41, 55).map(m => m.floor));
    assert.equal(down.page.hasMoreBefore, true);
    assert.equal(down.page.remainingBefore, 55);
    assert.equal(down.page.hasMoreAfter, false);
    assert.equal(down.page.remainingAfter, 0);

    // Duplicate floors & unsorted incoming are deduplicated and kept ascending
    const dedup = mergeBoundedWindow(
        [{ floor: 5, mes: 'old5' }, { floor: 6, mes: 'old6' }],
        [{ floor: 5, mes: 'new5' }, { floor: 4, mes: 'new4' }, { floor: 3, mes: 'new3' }],
        'older',
        45,
        6,
    );
    assert.deepEqual(dedup.messages.map(m => m.floor), [3, 4, 5, 6]);
    assert.equal(dedup.messages[2].mes, 'new5');
    assert.deepEqual(dedup.addedMessages.map(m => m.floor), [3, 4]);
    assert.deepEqual(dedup.droppedFloors, []);
});

test('timemachine-view ruler ticks: activeFloor virtual injection and <=80 sampling for 1000+ floors', () => {
    const sparseTrack = {
        trackId: 'head:c100',
        headCommitId: 'c100',
        totalFloors: 100,
        snapshots: [
            { floor: 1, commitId: 'c1', kind: 'start', isKey: true },
            { floor: 40, commitId: 'c40', kind: 'checkpoint', isKey: true, checkpointName: 'Gate' },
            { floor: 100, commitId: 'c100', kind: 'head', isKey: true },
        ],
    };
    const injectedAll = buildRulerTicks(sparseTrack, { mode: 'all', currentFloor: 55 });
    assert.deepEqual(injectedAll.map(tk => tk.floor), [1, 40, 55, 100]);
    assert.equal(injectedAll[2].isCurrent, true);
    assert.equal(injectedAll[2].tier, 'current');

    const injectedKey = buildRulerTicks(sparseTrack, { mode: 'key', currentFloor: 55 });
    assert.deepEqual(injectedKey.map(tk => tk.floor), [1, 40, 55, 100]);

    const hugeTrack = {
        trackId: 'head:c1200',
        headCommitId: 'c1200',
        totalFloors: 1200,
        snapshots: Array.from({ length: 1200 }, (_, idx) => {
            const fl = idx + 1;
            const isCp = fl === 333 || fl === 888;
            return {
                floor: fl,
                commitId: `c${fl}`,
                kind: isCp ? 'checkpoint' : (fl === 600 ? 'fork' : 'normal'),
                isKey: isCp || fl === 600,
                checkpointName: isCp ? `CP-${fl}` : null,
                forkCount: fl === 600 ? 2 : 0,
            };
        }),
    };
    const capped = buildRulerTicks(hugeTrack, { mode: 'all', currentFloor: 777 });
    assert.ok(capped.length <= 80, `expected <= 80 ticks, got ${capped.length}`);
    assert.equal(capped[0].floor, 1);
    assert.equal(capped[capped.length - 1].floor, 1200);
    for (const mustFloor of [1, 333, 600, 777, 888, 1200]) {
        assert.ok(capped.some(tk => tk.floor === mustFloor), `missing floor ${mustFloor}`);
    }
    assert.ok(capped.every((tk, i, arr) => i === 0 || tk.floor > arr[i - 1].floor));
});

test('helpers.cleanStoryText: strips partial unclosed opening attrs and preserves non-thinking ### 正文', () => {
    const partialAttr = '剧情正文第一段。<think_nya mood="tense" step=';
    assert.equal(cleanStoryText(partialAttr), '剧情正文第一段。');

    const nonThinkingBody = [
        '第一章的正式开篇段落非常长，包含足够多的人物对话与环境描写内容用于测试不会误删正文前言。',
        '### 正文',
        '第二部分继续推进剧情。',
    ].join('\n');
    const kept = cleanStoryText(nonThinkingBody);
    assert.ok(kept.includes('第一章的正式开篇段落'), 'non-thinking preamble >= 40 chars must be preserved');
    assert.ok(kept.includes('第二部分继续推进剧情'));

    const thinkingBody = '自检：检查人物关系与状态。\n  ### 正文  \r\n真实剧情内容开始。';
    assert.equal(cleanStoryText(thinkingBody), '真实剧情内容开始。');
});
