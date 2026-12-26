/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import './_mocks/luker-zh.js';
import { describe, test, expect, jest } from '@jest/globals';
import { renderSections } from '../../../public/scripts/extensions/orchestrator/lens/views/sections.js';
import { createHistoryView } from '../../../public/scripts/extensions/orchestrator/lens/views/history-view.js';

describe('orchestrator/lens/views/sections.js — no silent truncation', () => {
    test('does not truncate long tool call arguments, dispatch tasks, or > 12 kv entries', () => {
        const longTask = 'A'.repeat(900);
        const longArgVal = 'B'.repeat(700);
        const longRawArgs = 'C'.repeat(1600);
        const manyArgs = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, i === 0 ? longArgVal : `v${i}`]));

        const list = renderSections([
            { kind: 'tool_call', title: 'Tool: dispatch_subagent', status: 'done', meta: { args: { subagentId: 'scout', task: longTask } } },
            { kind: 'tool_call', title: 'Tool: chat_search', status: 'done', meta: { args: manyArgs } },
            { kind: 'tool_call', title: 'Tool: custom_raw', status: 'done', body: longRawArgs },
        ], { mode: 'director', agentId: 'main' });

        expect(list.textContent).toContain(longTask);
        expect(list.textContent).toContain(longArgVal);
        expect(list.textContent).toContain('v15');
        expect(list.textContent).toContain(longRawArgs);
    });
});

describe('orchestrator/lens/views/history-view.js — pagination and composite keys', () => {
    test('paginates anchors with Load more instead of silent slice(0, 50)', () => {
        const anchors = Array.from({ length: 65 }, (_, i) => ({
            floor: i + 1,
            capsuleText: `Capsule #${i + 1}`,
            stageOutputs: [],
        }));
        const app = {
            snapshot: () => ({ chatId: 'c1', anchors }),
            recorder: { history: () => [], currents: () => [], removeWhere: jest.fn() },
            runKey: (r) => `${r.source || 'orchestrator'}:${r.runId}`,
            openRun: jest.fn(),
            showText: jest.fn(),
        };
        const view = createHistoryView(app);
        view.render();

        expect(view.el.querySelectorAll('.ol-hrow.is-anchor').length).toBe(50);
        const loadMore = [...view.el.querySelectorAll('button')].find(b => b.textContent.includes('加载更多') || b.textContent.includes('Load more'));
        expect(loadMore).toBeTruthy();

        loadMore.click();
        expect(view.el.querySelectorAll('.ol-hrow.is-anchor').length).toBe(65);
    });

    test('Clear records removes by composite source:runId key without wiping other sources sharing runId', async () => {
        const runs = [
            { runId: 'r1', source: 'orchestrator', chatId: 'c1', mode: 'spec', status: 'done', startedAtWall: 1000, rounds: [] },
            { runId: 'r1', source: 'search', chatId: 'c2', mode: 'search', status: 'done', startedAtWall: 1000, rounds: [] },
        ];
        const removed = [];
        const app = {
            snapshot: () => ({ chatId: 'c1', anchors: [] }),
            recorder: {
                history: () => runs,
                currents: () => [],
                removeWhere: (pred) => {
                    for (const item of runs) if (pred(item)) removed.push(`${item.source}:${item.runId}`);
                },
            },
            runKey: (r) => `${r.source || 'orchestrator'}:${r.runId}`,
            openRun: jest.fn(),
            showText: jest.fn(),
        };
        const view = createHistoryView(app);
        document.body.appendChild(view.el);
        try {
            view.render();

            const clearBtn = [...view.el.querySelectorAll('button')].find(b => b.textContent.includes('清空') || b.textContent.includes('Clear'));
            clearBtn.click();

            // Cancel first -> nothing removed
            const cancelBtn = document.body.querySelector('.lw-dialog .lw-btn.is-ghost');
            expect(cancelBtn).toBeTruthy();
            cancelBtn.click();
            await Promise.resolve();
            await Promise.resolve();
            expect(removed).toEqual([]);

            // Click again and confirm -> removes only current chat run
            clearBtn.click();
            const confirmBtn = document.body.querySelector('.lw-dialog .lw-btn.is-danger');
            expect(confirmBtn).toBeTruthy();
            confirmBtn.click();
            await Promise.resolve();
            await Promise.resolve();

            expect(removed).toEqual(['orchestrator:r1']);
        } finally {
            view.el.remove();
            document.body.querySelectorAll('.lw-dialog-backdrop').forEach(n => n.remove());
        }
    });
});
