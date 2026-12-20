/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import './_mocks/luker-zh.js';
import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import cytoscape from '../../../node_modules/cytoscape/dist/cytoscape.esm.min.mjs';
import { mountMemoryLens } from '../../../public/scripts/extensions/memory-graph/lens/app.js';

function makeSource(snapshotFactory, { editable = true } = {}) {
    const editFns = editable
        ? {
            forChat: () => ({
                updateNode: jest.fn(async () => ({})),
                createNode: jest.fn(async () => ({})),
                removeNode: jest.fn(async () => ({})),
                addEdge: jest.fn(async () => ({})),
                updateEdge: jest.fn(async () => ({})),
                removeEdge: jest.fn(async () => ({})),
                restore: jest.fn(async () => {}),
            }),
        }
        : null;
    return {
        load: jest.fn(async () => snapshotFactory()),
        ...(editFns ? { edit: editFns } : {}),
        settings: {
            read: () => ({
                values: {},
                options: { connections: [], presets: [], positions: {}, roles: {}, compressibleTypes: [] },
                advanced: { values: {}, defaults: {}, scope: 'global', hasAvatar: false, hasOverride: false, avatar: '', characterName: '' },
            }),
            set: (_k, v) => v,
            subscribe: () => () => {},
        },
        schema: {
            read: async () => ({
                avatar: '',
                hasAvatar: false,
                characterName: '',
                hasOverride: false,
                scope: 'global',
                types: [],
            }),
        },
        ops: {
            status: () => '',
            onStatus: () => () => {},
            stats: () => ({ nodeCount: 0, edgeCount: 0, messageCount: 0, sourceMessageCount: 0, levelCount: { semantic: 0 } }),
        },
    };
}

async function flushAsync() {
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
}

function makeThreadMultiEdgeSnapshot() {
    return {
        chatKey: 'chat-multi-edge',
        chatLabel: 'Multi-edge test',
        nodes: [
            { id: 't_1', type: 'thread', level: 'semantic', title: '航线争夺', seq_to: 50, fields: { status: 'active', note: '轮替值守' } },
            { id: 'e_1', type: 'event', level: 'semantic', title: '初次交锋', seq_to: 20, fields: { summary: '时间: 首日\n地点: 山谷\n\n初次交锋。' } },
            { id: 'e_2', type: 'event', level: 'semantic', title: '定下轮替', seq_to: 30, fields: { summary: '时间: 次日\n地点: 偏厅\n\n定下轮替。' } },
            { id: 'e_3', type: 'event', level: 'semantic', title: '夜间突袭', seq_to: 50, fields: { summary: '时间: 三日\n地点: 码头\n\n夜间突袭。' } },
        ],
        edges: [
            { from: 'e_1', to: 't_1', type: 'advances' },
            { from: 'e_2', to: 't_1', type: 'advances' },
            { from: 'e_2', to: 't_1', type: 'updates' },
            { from: 'e_3', to: 't_1', type: 'advances' },
            { from: 't_1', to: 'e_3', type: 'advances' },
            { from: 'e_3', to: 't_1', type: 'updates' },
            { from: 't_1', to: 'e_3', type: 'updates' },
        ],
        schema: {
            types: [
                { id: 'event', tableColumns: ['summary'] },
                { id: 'thread', tableColumns: ['title', 'status', 'note'] },
            ],
        },
    };
}

function makeManyEventsSnapshot(count = 15) {
    const nodes = [
        { id: 't_long', type: 'thread', level: 'semantic', title: '长线任务', seq_to: count * 10, fields: { status: 'active', note: '持续推进' } },
    ];
    const edges = [];
    for (let i = 1; i <= count; i++) {
        const id = `e_${i}`;
        nodes.push({
            id,
            type: 'event',
            level: 'semantic',
            title: `阶段事件 ${i}`,
            seq_to: i * 10,
            fields: { summary: `时间: 第 ${i} 日\n地点: 营地\n\n阶段事件 ${i}。` },
        });
        edges.push({ from: id, to: 't_long', type: 'advances' });
        if (i % 2 === 0) edges.push({ from: id, to: 't_long', type: 'updates' });
    }
    return {
        chatKey: 'chat-many-events',
        chatLabel: 'Many events test',
        nodes,
        edges,
        schema: {
            types: [
                { id: 'event', tableColumns: ['summary'] },
                { id: 'thread', tableColumns: ['title', 'status', 'note'] },
            ],
        },
    };
}

let lens = null;
let host = null;
let origCytoscape;
let origScrollIntoView;

beforeEach(() => {
    document.body.innerHTML = '';
    if (typeof globalThis.structuredClone !== 'function') {
        globalThis.structuredClone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
    }
    globalThis.localStorage?.clear?.();
    globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
    origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = jest.fn();
    origCytoscape = globalThis.cytoscape;
    globalThis.cytoscape = (opts) => cytoscape({ ...opts, container: undefined, headless: true });

    host = document.createElement('div');
    document.body.appendChild(host);
});

afterEach(() => {
    lens?.destroy?.();
    lens = null;
    if (origCytoscape === undefined) delete globalThis.cytoscape;
    else globalThis.cytoscape = origCytoscape;
    Element.prototype.scrollIntoView = origScrollIntoView;
});

function makeMomentRollupSnapshot() {
    return {
        chatKey: 'chat-moment-rollup',
        chatLabel: 'Moment rollup test',
        nodes: [
            {
                id: 'm_r1',
                type: 'moment',
                level: 'semantic',
                semantic_rollup: true,
                semantic_depth: 1,
                title: '灯塔顶层盟约',
                seq_to: 20,
                children_ids: ['m_1', 'm_2'],
                fields: { summary: '两人于灯塔顶层交换旧信物，确立长期同盟。\n\n此后双方共同守望海域。' },
            },
            {
                id: 'm_1',
                type: 'moment',
                level: 'semantic',
                title: '交换铜匙',
                seq_to: 10,
                parent_id: 'm_r1',
                archived: true,
                fields: { when: '首日入夜', detail: '递出半枚铜匙', meaning: '互信起点' },
            },
            {
                id: 'm_2',
                type: 'moment',
                level: 'semantic',
                title: '立下守望之约',
                seq_to: 20,
                parent_id: 'm_r1',
                archived: true,
                fields: { when: '次日拂晓', detail: '在塔顶立誓', meaning: '同盟成形' },
            },
            {
                id: 'c_1',
                type: 'character_sheet',
                level: 'semantic',
                title: '林栖',
                seq_to: 20,
                fields: { identity: '守塔人' },
            },
        ],
        edges: [
            { from: 'm_r1', to: 'm_1', type: 'semantic_contains' },
            { from: 'm_r1', to: 'm_2', type: 'semantic_contains' },
            { from: 'm_r1', to: 'c_1', type: 'mentions' },
        ],
        schema: {
            types: [
                { id: 'moment', label: '瞬间', tableColumns: ['title', 'when', 'detail', 'meaning'] },
                { id: 'character_sheet', tableColumns: ['title', 'identity'] },
            ],
        },
    };
}

describe('Memory Lens inspector entity events view', () => {

    test('deduplicates events with multiple relation edges and displays aggregated relation tags', async () => {
        lens = mountMemoryLens({ source: makeSource(makeThreadMultiEdgeSnapshot), container: host, opts: { subview: 'graph' } });
        await flushAsync();

        lens.app.select('t_1');
        const items = [...host.querySelectorAll('.ml-insp-eventlist > li')];
        expect(items.length).toBe(3);

        const sectionTitles = [...host.querySelectorAll('.ml-insp-block .lw-sec-title')].map(el => el.textContent);
        expect(sectionTitles.some(text => text.includes('· 3'))).toBe(true);

        const rows = items.map(li => ({
            title: li.querySelector('.ml-nodelink-title')?.textContent,
            tagCount: li.querySelectorAll('.ml-nodelink-tags .ml-tag-muted').length,
            tags: [...li.querySelectorAll('.ml-nodelink-tags .ml-tag-muted')].map(el => el.textContent),
            meta: li.querySelector('.ml-nodelink-meta')?.textContent,
        }));
        expect(rows.map(r => r.title)).toEqual(['夜间突袭', '定下轮替', '初次交锋']);
        expect(rows.map(r => r.tagCount)).toEqual([2, 2, 1]);
        expect(rows[0].tags[0]).toBeTruthy();
        expect(rows[0].tags[1]).toBeTruthy();
        expect(rows[0].tags[0]).not.toBe(rows[0].tags[1]);
        expect(rows[1].tags).toEqual(rows[0].tags);
        expect(rows[2].tags).toEqual([rows[0].tags[0]]);
        expect(rows[0].meta).toContain('50');
        expect(rows[1].meta).toContain('30');
        expect(rows[2].meta).toContain('20');
    });

    test('provides View in timeline action for threads and focuses timeline on the thread', async () => {
        lens = mountMemoryLens({ source: makeSource(makeThreadMultiEdgeSnapshot), container: host, opts: { subview: 'graph' } });
        await flushAsync();

        lens.app.select('t_1');
        const timelineBtn = host.querySelector('.ml-insp-block .ml-linkbtn');
        expect(timelineBtn).not.toBeNull();

        timelineBtn.click();
        expect(lens.app.state().view).toBe('timeline');
        expect(lens.app.state().filters.focusEntityId).toBe('t_1');
    });

    test('expands beyond 12 unique linked events when clicking Show more', async () => {
        lens = mountMemoryLens({ source: makeSource(() => makeManyEventsSnapshot(15)), container: host, opts: { subview: 'graph' } });
        await flushAsync();

        lens.app.select('t_long');
        expect(host.querySelectorAll('.ml-insp-eventlist > li').length).toBe(12);

        const showMoreBtn = host.querySelector('.ml-insp-block button.ml-insp-more');
        expect(showMoreBtn).not.toBeNull();
        expect(showMoreBtn.textContent).toContain('3');

        showMoreBtn.click();
        expect(host.querySelectorAll('.ml-insp-eventlist > li').length).toBe(15);
        expect(host.querySelector('.ml-insp-block button.ml-insp-more')).toBeNull();
    });

    test('clicking the header degree chip opens the Relationships modal when editable', async () => {
        lens = mountMemoryLens({ source: makeSource(makeThreadMultiEdgeSnapshot, { editable: true }), container: host, opts: { subview: 'graph' } });
        await flushAsync();

        lens.app.select('t_1');
        const degreeBtn = [...host.querySelectorAll('.ml-insp-meta button.ml-chip-btn')]
            .find(btn => !btn.querySelector('.ml-chip-mono'));
        expect(degreeBtn).toBeDefined();
        expect(degreeBtn.textContent).toContain('5');

        degreeBtn.click();
        expect(host.querySelector('.ml-edge-list')).not.toBeNull();
    });

    test('renders degree chip as non-interactive span in read-only mode and deduplicates location multi-edges', async () => {
        const snap = () => ({
            chatKey: 'chat-readonly',
            chatLabel: 'Read-only test',
            nodes: [
                { id: 'loc_1', type: 'location_state', level: 'semantic', title: '外围洞府', seq_to: 20, fields: { state: '已弃置' } },
                { id: 'e_1', type: 'event', level: 'semantic', title: '初入洞府', seq_to: 10, fields: { summary: '初入洞府。' } },
                { id: 'e_2', type: 'event', level: 'semantic', title: '离开洞府', seq_to: 20, fields: { summary: '离开洞府。' } },
            ],
            edges: [
                { from: 'e_1', to: 'loc_1', type: 'occurred_at' },
                { from: 'e_1', to: 'loc_1', type: 'related' },
                { from: 'e_2', to: 'loc_1', type: 'occurred_at' },
            ],
            schema: {
                types: [
                    { id: 'event', tableColumns: ['summary'] },
                    { id: 'location_state', tableColumns: ['title', 'state'] },
                ],
            },
        });
        lens = mountMemoryLens({ source: makeSource(snap, { editable: false }), container: host, opts: { subview: 'graph' } });
        await flushAsync();

        lens.app.select('loc_1');
        expect([...host.querySelectorAll('.ml-insp-meta button.ml-chip-btn')].filter(btn => !btn.querySelector('.ml-chip-mono'))).toHaveLength(0);
        const degreeSpan = host.querySelector('.ml-insp-meta span.ml-chip[title]');
        expect(degreeSpan).not.toBeNull();
        expect(degreeSpan.textContent).toContain('3');

        const rows = [...host.querySelectorAll('.ml-insp-eventlist > li')].map(li => ({
            title: li.querySelector('.ml-nodelink-title')?.textContent,
            tags: [...li.querySelectorAll('.ml-nodelink-tags .ml-tag-muted')].map(el => el.textContent),
        }));
        expect(rows.map(r => r.title)).toEqual(['离开洞府', '初入洞府']);
        expect(rows[0].tags).toHaveLength(1);
        expect(rows[1].tags).toHaveLength(2);
        expect(rows[1].tags[0]).toBe(rows[0].tags[0]);
        expect(rows[1].tags[1]).toBeTruthy();
        expect(rows[1].tags[1]).not.toBe(rows[1].tags[0]);
    });
});

describe('Memory Lens inspector non-event rollups', () => {
    test('renders editable prose summary, depth badge, relations, and clickable children for non-event rollup without empty leaf fields', async () => {
        const updateNode = jest.fn(async () => ({}));
        const source = makeSource(makeMomentRollupSnapshot);
        source.edit = {
            forChat: () => ({
                updateNode,
                createNode: jest.fn(async () => ({})),
                removeNode: jest.fn(async () => ({})),
                addEdge: jest.fn(async () => ({})),
                updateEdge: jest.fn(async () => ({})),
                removeEdge: jest.fn(async () => ({})),
                restore: jest.fn(async () => {}),
            }),
        };
        lens = mountMemoryLens({ source, container: host, opts: { subview: 'graph' } });
        await flushAsync();

        lens.app.select('m_r1');

        expect(host.querySelector('.ml-insp-toprow .ml-tl-tag')).not.toBeNull();
        expect(host.querySelector('.ml-insp-fields')).toBeNull();

        const prose = host.querySelector('.ml-insp-prose');
        expect(prose).not.toBeNull();
        expect(prose.classList.contains('ml-editable')).toBe(true);
        expect(prose.dataset.editable).toBe('true');
        expect([...prose.querySelectorAll('p')].map(p => p.textContent)).toEqual([
            '两人于灯塔顶层交换旧信物，确立长期同盟。',
            '此后双方共同守望海域。',
        ]);

        const relTitles = [...host.querySelectorAll('.ml-insp-rellist .ml-nodelink-title')].map(el => el.textContent);
        expect(relTitles).toContain('林栖');

        const childLinks = [...host.querySelectorAll('.ml-insp-children .ml-nodelink')];
        expect(childLinks).toHaveLength(2);
        expect(childLinks.map(btn => btn.querySelector('.ml-nodelink-title')?.textContent)).toEqual(['交换铜匙', '立下守望之约']);

        // Editing rollup summary commits to fields.summary
        prose.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        const summaryEditor = host.querySelector('.ml-inline-input');
        expect(summaryEditor).not.toBeNull();
        summaryEditor.value = '修改后的阶段摘要。';
        host.querySelector('.ml-inline-actions .lw-btn.is-primary').click();
        await flushAsync();
        expect(updateNode).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'm_r1' }),
            { fields: { summary: '修改后的阶段摘要。' } },
        );

        // Editing rollup header title commits to node.title (key: '') even if fields.title exists or not
        const titleEl = host.querySelector('.ml-insp-title');
        titleEl.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        const titleEditor = host.querySelector('.ml-inline-input');
        expect(titleEditor).not.toBeNull();
        titleEditor.value = '新盟约标题';
        host.querySelector('.ml-inline-actions .lw-btn.is-primary').click();
        await flushAsync();
        expect(updateNode).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'm_r1' }),
            { title: '新盟约标题' },
        );

        childLinks[0].click();
        expect(lens.app.state().selectedId).toBe('m_1');
    });

    test('renders normal leaf fields plus Hierarchy block with clickable parent link for compressed non-event leaf', async () => {
        lens = mountMemoryLens({ source: makeSource(makeMomentRollupSnapshot), container: host, opts: { subview: 'graph' } });
        await flushAsync();

        lens.app.select('m_1');

        const fields = host.querySelector('.ml-insp-fields');
        expect(fields).not.toBeNull();
        const values = [...fields.querySelectorAll('dd')].map(dd => dd.textContent);
        expect(values).toEqual(['首日入夜', '递出半枚铜匙', '互信起点']);

        const parentLinks = [...host.querySelectorAll('.ml-insp-block .ml-nodelink')];
        const parentBtn = parentLinks.find(btn => btn.querySelector('.ml-nodelink-title')?.textContent === '灯塔顶层盟约');
        expect(parentBtn).toBeDefined();
        expect(parentBtn.querySelector('.ml-nodelink-meta')?.textContent).toBeTruthy();

        parentBtn.click();
        expect(lens.app.state().selectedId).toBe('m_r1');
    });

    test('Add relationship form leaves To select unselected (selectedIndex === -1) and cleans up luker-select on close', async () => {
        const { openEdgeManager } = await import('../../../public/scripts/extensions/memory-graph/lens/edit/node-forms.js');
        lens = mountMemoryLens({ source: makeSource(makeMomentRollupSnapshot), container: host, opts: { subview: 'graph' } });
        await flushAsync();

        const model = lens.app.model();
        const node = model.nodes.get('m_1');
        openEdgeManager(lens.app, node);

        const addBtn = [...host.querySelectorAll('.ml-edge-list button')].find(btn => btn.textContent.includes('添加关系') || btn.textContent.includes('Add relationship'));
        expect(addBtn).toBeDefined();
        addBtn.click();

        const selectWraps = [...host.querySelectorAll('.ml-dialog .luker-select')];
        expect(selectWraps).toHaveLength(3);
        const toWrap = selectWraps[1];
        expect(toWrap.selectedIndex).toBe(-1);
        expect(toWrap.select.selectedIndex).toBe(-1);
        expect(toWrap.value).toBe('');
        expect(toWrap.trigger.querySelector('.luker-select-trigger__label')?.classList.contains('is-placeholder')).toBe(true);

        toWrap.trigger.click();
        expect(document.querySelector('.luker-select-panel')).not.toBeNull();

        const cancelBtn = [...host.querySelectorAll('.ml-schema-modal-foot button')][0];
        cancelBtn.click();
        expect(document.querySelector('.luker-select-panel')).toBeNull();
        expect(host.querySelectorAll('.ml-schema-modal')).toHaveLength(0);
    });
});
