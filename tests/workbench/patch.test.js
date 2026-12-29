/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, expect, beforeEach, afterEach, jest } from '@jest/globals';

import { saveSettingsChecked } from '../../public/scripts/lens-shared/model/patch.js';
import {
    AI_VFS_TURN_UNDO_KIND,
    WORKBENCH_HISTORY_NAMESPACE,
    createAiVfsTurnUndoHandler,
    createHistory as rawCreateHistory,
} from '../../public/scripts/extensions/workbench/model/history.js';
import { buildBudget, budgetNote } from '../../public/scripts/extensions/workbench/model/budget.js';
import { renderMarkdown } from '../../public/scripts/extensions/workbench/ui/markdown.js';

const createdHistories = [];
function createHistory(...args) {
    const inst = rawCreateHistory(...args);
    createdHistories.push(inst);
    return inst;
}

function createFakeGlobalStateContext() {
    const docs = new Map();
    const listeners = new Map();
    let failNextUpdate = null;
    let failNextGet = null;
    const ctx = {
        getGlobalState: jest.fn(async (ns) => {
            if (failNextGet) {
                const err = failNextGet;
                failNextGet = null;
                return { ok: false, state: null, reason: 'transport_error', hint: String(err?.message || err) };
            }
            const raw = docs.get(ns);
            return { ok: true, state: raw ? JSON.parse(JSON.stringify(raw)) : null };
        }),
        updateGlobalState: jest.fn(async (ns, updater) => {
            if (failNextUpdate) {
                const err = failNextUpdate;
                failNextUpdate = null;
                return { ok: false, reason: 'http_error', hint: String(err?.message || err) };
            }
            const cur = docs.get(ns);
            const currentClone = cur ? JSON.parse(JSON.stringify(cur)) : {};
            const next = await updater(currentClone, { attempt: 0, namespace: ns });
            if (next === undefined || next === null) {
                return { ok: true, state: currentClone, updated: false };
            }
            const stored = JSON.parse(JSON.stringify(next));
            docs.set(ns, stored);
            return { ok: true, state: JSON.parse(JSON.stringify(stored)), updated: true };
        }),
        getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-hist' }),
        eventTypes: {
            AI_TURN_UPDATED: 'ai_turn_updated',
            VFS_MUTATED: 'ai_vfs_mutated',
        },
        eventSource: {
            on(evt, fn) {
                if (!listeners.has(evt)) listeners.set(evt, new Set());
                listeners.get(evt).add(fn);
            },
            off(evt, fn) { listeners.get(evt)?.delete(fn); },
            removeListener(evt, fn) { listeners.get(evt)?.delete(fn); },
            emit(evt, payload) {
                for (const fn of [...(listeners.get(evt) || [])]) fn(payload);
            },
        },
    };
    return {
        ctx,
        docs,
        setFailNextUpdate: (err) => { failNextUpdate = err; },
        setFailNextGet: (err) => { failNextGet = err; },
    };
}

afterEach(() => {
    while (createdHistories.length) createdHistories.pop()?.destroy?.();
});

beforeEach(() => {
    document.body.innerHTML = '';
    globalThis.toastr = { error: jest.fn(), warning: jest.fn(), info: jest.fn() };
    jest.restoreAllMocks();
});

test('failing undo keeps history entry marked not undone and retryable', async () => {
    const { ctx } = createFakeGlobalStateContext();
    let shouldFail = true;
    const history = createHistory({ getContext: () => ctx });
    const id = history.record({
        ws: 'preset',
        title: 't',
        undo: async () => {
            if (shouldFail) throw new Error('undo failed');
        },
    });
    await expect(history.undo(id)).rejects.toThrow('undo failed');
    expect(history.list()[0].undone).toBe(false);
    expect(history.canUndo(id)).toBe(true);
    shouldFail = false;
    await history.undo(id);
    await history.flush();
    expect(history.list()[0].undone).toBe(true);
});

test('saveSettingsChecked fails if onSaved never fires and succeeds when onSaved fires', async () => {
    await expect(saveSettingsChecked({ saveSettings: async () => {} })).rejects.toMatchObject({ code: 'write-failed' });
    await expect(saveSettingsChecked({ saveSettings: async (_, options) => options.onSaved() })).resolves.toBeUndefined();
});

test('history.js persists non-VFS entries in server Global State and preserves existing cache on server write/load errors', async () => {
    const { ctx, docs, setFailNextUpdate, setFailNextGet } = createFakeGlobalStateContext();
    const errors = [];
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const history = createHistory({ getContext: () => ctx, onError: (err) => errors.push(err) });
    history.record({ ws: 'simple', title: 'first' });
    await history.flush();
    expect(docs.get(WORKBENCH_HISTORY_NAMESPACE)?.entries).toHaveLength(1);

    setFailNextUpdate(new Error('server write failed'));
    history.record({ ws: 'simple', title: 'second' });
    await history.flush();
    expect(errors).toHaveLength(1);
    expect(errors[0].type).toBe('storage');
    expect(history.getStorageError()?.type).toBe('storage');
    expect(consoleSpy).toHaveBeenCalled();
    expect(globalThis.toastr.error).toHaveBeenCalled();
    // Server doc remains intact on failed write
    expect(docs.get(WORKBENCH_HISTORY_NAMESPACE)?.entries).toHaveLength(1);

    // Load error preserves in-memory cache
    setFailNextGet(new Error('server read failed'));
    await history.refresh({ turns: false, state: true });
    expect(history.getStorageError()?.type).toBe('load');
    expect(history.list().some(e => e.title === 'first')).toBe(true);
});

test('history.js merges server TurnLedger turns (CLI, MCP, AI Assistant), updates live via AI_TURN_UPDATED, and reverts via server endpoint', async () => {
    const { ctx } = createFakeGlobalStateContext();
    const serverTurns = [
        {
            turnId: 'cli_1',
            sessionId: 'luker-cli',
            source: 'cli',
            status: 'finalized',
            updatedAt: '2026-12-29T10:00:00.000Z',
            finalizedAt: '2026-12-29T10:00:00.000Z',
            revertedAt: null,
            revertedResourceIds: [],
            changes: [{ resourceId: 'card:Alice.png', path: '/character/by-avatar/Alice.png/card.json', label: 'Alice Card', action: 'modify' }],
        },
        {
            turnId: 'mcp_1',
            sessionId: 'luker-mcp',
            source: 'mcp',
            status: 'finalized',
            updatedAt: '2026-12-29T11:00:00.000Z',
            finalizedAt: '2026-12-29T11:00:00.000Z',
            revertedAt: null,
            revertedResourceIds: [],
            changes: [
                { resourceId: 'wb_entry:Lore#1', path: '/worldbooks/all/Lore/entries/1.json', label: 'Lore #1', action: 'add' },
                { resourceId: 'wb_entry:Lore#2', path: '/worldbooks/all/Lore/entries/2.json', label: 'Lore #2', action: 'modify' },
            ],
        },
        {
            turnId: 'empty_active',
            sessionId: 'luker-cli',
            source: 'cli',
            status: 'in_progress',
            updatedAt: '2026-12-29T12:00:00.000Z',
            finalizedAt: null,
            revertedAt: null,
            revertedResourceIds: [],
            changes: [],
        },
    ];

    const fetchFn = jest.fn(async (url, init = {}) => {
        if (url === '/api/ai/turns' && init.method === 'GET') {
            return { ok: true, status: 200, json: async () => ({ turns: serverTurns }) };
        }
        if (url === '/api/ai/turns/revert' && init.method === 'POST') {
            const body = JSON.parse(init.body);
            return { ok: true, status: 200, json: async () => ({ ok: true, reverted: [body.turnId], skippedNoop: [], conflicts: [] }) };
        }
        return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
    });

    const history = createHistory({
        getContext: () => ctx,
        fetchFn,
        undoHandlers: {
            [AI_VFS_TURN_UNDO_KIND]: createAiVfsTurnUndoHandler({ getContext: () => ctx, fetchFn }),
        },
    });
    history.record({ ws: 'simple', title: 'Quick Setup bundle', at: Date.parse('2026-12-29T09:00:00.000Z') });
    await history.flush();
    await history.refresh();

    const list = history.list();
    // Empty in-progress turn is filtered out; CLI + MCP + Global State entries appear newest-first
    expect(list.map(e => ({ ws: e.ws, from: e.from, turnId: e.turnId || null }))).toEqual([
        { ws: 'mcp', from: 'MCP', turnId: 'mcp_1' },
        { ws: 'cli', from: 'CLI', turnId: 'cli_1' },
        { ws: 'simple', from: 'Workbench', turnId: null },
    ]);

    // Undo CLI turn through history.undo()
    expect(history.canUndo('turn:cli_1')).toBe(true);
    await history.undo('turn:cli_1');
    expect(history.getTurnStatus('cli_1')?.status).toBe('reverted');
    expect(history.list().find(e => e.turnId === 'cli_1')?.undone).toBe(true);

    // Live WebSocket AI_TURN_UPDATED updates status immediately without polling
    ctx.eventSource.emit('ai_turn_updated', {
        event: 'reverted',
        turn: {
            ...serverTurns[1],
            status: 'reverted',
            revertedAt: '2026-12-29T12:30:00.000Z',
            revertedResourceIds: ['wb_entry:Lore#1', 'wb_entry:Lore#2'],
        },
    });
    expect(history.getTurnStatus('mcp_1')?.status).toBe('reverted');
    expect(history.list().find(e => e.turnId === 'mcp_1')?.undone).toBe(true);
});

test('budget and markdown render safely via markdown-it and KaTeX', () => {
    const budget = buildBudget({
        this_main_api: 'openai',
        finalPromptTokens: 2000,
        thisPrompt_max_context: 4000,
        oaiPromptTokens: 800,
        charDescriptionTokens: 200,
        worldInfoStringTokens: 500,
        ActualChatHistoryTokens: 700,
    }, { memory: 300 });
    expect(budget.total).toBe(2000);
    expect(budget.parts.find(p => p.key === 'memory')?.tokens).toBe(300);
    expect(budget.parts.find(p => p.key === 'world')?.tokens).toBe(200);
    expect(budgetNote(budget, [100, 100, 100, 100, 100])).toBe('');

    const md = renderMarkdown('# Heading\n\n<script>alert(1)</script> **bold `nested`** `code` $K$\n\n- item 1');
    expect(md.querySelector('script')).toBeNull();
    expect(md.querySelector('strong')?.textContent).toBe('bold nested');
    expect(md.querySelectorAll('code')[1]?.textContent).toBe('code');
    expect(md.querySelector('.katex')).not.toBeNull();
});
