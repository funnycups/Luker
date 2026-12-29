/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { button, segmented, setButtonExternalDisabled } from '../../public/scripts/lens-shared/ui.js';
import {
    askTools,
    askSystemPrompt,
    runAsk,
    buildAskHistory,
    revertAiVfsTurn,
    WORKBENCH_AGENT_REQUEST_SOURCE,
    AI_VFS_TURN_UNDO_KIND,
    UNIFIED_ASK_TOOL_NAMES,
} from '../../public/scripts/extensions/workbench/model/ask.js';
import {
    createHistory,
    createAiVfsTurnUndoHandler,
} from '../../public/scripts/extensions/workbench/model/history.js';
import { createAskPage } from '../../public/scripts/extensions/workbench/pages/ask.js';
import { aiRequest, resolveAskBudget } from '../../public/scripts/extensions/workbench/source-luker.js';

function flushMicrotasks() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

async function waitFor(predicate, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeMemoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: (k) => { map.delete(k); },
    };
}

describe('Unified Workbench Agent loop, tools, turn lifecycle, and inline diff/undo UI', () => {
    let origFetch;
    let origLuker;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        origLuker = globalThis.Luker;
        document.body.innerHTML = '';
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        if (origLuker === undefined) delete globalThis.Luker;
        else globalThis.Luker = origLuker;
        jest.restoreAllMocks();
    });

    test('askTools exposes the exact 11 unified tools and gates wb_app_capture on acceptsImages', () => {
        const fullTools = askTools({ acceptsImages: true });
        const fullNames = fullTools.map(t => t.function.name);
        expect(fullNames).toEqual([
            'wb_bash',
            'wb_read',
            'wb_edit',
            'wb_write',
            'wb_prompt_simulate',
            'wb_regex_test',
            'wb_app_snapshot',
            'wb_app_interact',
            'wb_app_capture',
            'wb_app_evaluate',
            'wb_perf_report',
        ]);
        expect(fullNames).toEqual(UNIFIED_ASK_TOOL_NAMES);

        const textOnlyTools = askTools({ acceptsImages: false });
        const textOnlyNames = textOnlyTools.map(t => t.function.name);
        expect(textOnlyNames).toHaveLength(10);
        expect(textOnlyNames).not.toContain('wb_app_capture');
    });

    test('askSystemPrompt preserves default fallback, dynamic <available_skills>, and custom override', () => {
        const def = askSystemPrompt();
        expect(typeof def).toBe('string');
        expect(def.length).toBeGreaterThan(0);
        expect(askSystemPrompt('')).toBe(def);
        expect(askSystemPrompt('   ')).toBe(def);
        expect(askSystemPrompt('Custom override prompt')).toBe('Custom override prompt');

        const withSkills = askSystemPrompt('', [
            { name: 'luker-vfs-and-schemas', scope: { kind: 'workbench' }, description: 'VFS schemas' },
            { name: 'luker-troubleshooting', scope: { kind: 'workbench' }, description: 'Troubleshooting' },
        ]);
        expect(withSkills).toContain('<available_skills>');
        expect(withSkills).toContain('/skills/workbench/luker-vfs-and-schemas/SKILL.md');
        expect(withSkills).toContain('/skills/workbench/luker-troubleshooting/SKILL.md');
    });

    test('runAsk runs flushPendingWrites -> turns/begin -> vfs/page tools -> turns/finalize and completes on plain text', async () => {
        const callsLog = [];
        const flushPendingWrites = jest.fn(async () => {
            callsLog.push('flush');
        });
        const ctx = {
            getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-123' }),
            aiBridge: {
                getTabId: () => 'tab_42',
                flushPendingWrites,
            },
        };

        const sampleChanges = [
            {
                resourceId: 'wb_entry:Lore#7',
                path: '/worldbooks/all/Lore/entries/7.json',
                label: 'Lore #7',
                action: 'modify',
                unifiedDiff: '--- /worldbooks/all/Lore/entries/7.json\n+++ /worldbooks/all/Lore/entries/7.json\n@@ -1,1 +1,1 @@\n-disable: true\n+disable: false\n',
            },
        ];

        const fetchFn = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : null;
            callsLog.push({ url, method: init.method, headers: init.headers, body });
            if (url === '/api/ai/turns/begin') {
                return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            }
            if (url === '/api/ai/vfs/bash') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ exitCode: 0, stdout: '/worldbooks/all/Lore/entries/7.json\n', stderr: '', totalBytes: 36, totalLines: 1 }),
                };
            }
            if (url === '/api/ai/vfs/edit') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true, path: body.path, replacements: 1, snippetDiff: '-disable: true\n+disable: false' }),
                };
            }
            if (url === '/api/ai/page/action') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true, simId: 'sim_1', scratchPath: '/scratch/simulations/sim_1/', totalTokens: 1200 }),
                };
            }
            if (url === '/api/ai/turns/finalize') {
                return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: sampleChanges }) };
            }
            throw new Error(`Unexpected fetch ${url}`);
        });

        let round = 0;
        const request = jest.fn(async (_messages, _tools, meta) => {
            round += 1;
            expect(meta?.requestSource).toBe(WORKBENCH_AGENT_REQUEST_SOURCE);
            if (round === 1) {
                return {
                    text: '',
                    calls: [
                        { id: 'c_bash', name: 'wb_bash', args: { command: 'rg -l "sword" /worldbooks/bound' } },
                        { id: 'c_edit', name: 'wb_edit', args: { path: '/worldbooks/all/Lore/entries/7.json', old_string: '"disable": true', new_string: '"disable": false' } },
                        { id: 'c_sim', name: 'wb_prompt_simulate', args: { user_message: 'draw sword' } },
                    ],
                    usage: { prompt_tokens: 1000, completion_tokens: 150 },
                };
            }
            return {
                text: 'Enabled Lore #7 and verified with simulation (see req_abc12345).',
                calls: [],
                usage: { prompt_tokens: 1600, completion_tokens: 60 },
            };
        });

        const result = await runAsk({
            question: 'Why did sword lore not trigger? Fix it.',
            sessionId: 'sess_1',
            turnId: 'turn_1',
            context: ctx,
            fetchFn,
            request,
        });

        expect(callsLog[0]).toBe('flush');
        expect(callsLog[1].url).toBe('/api/ai/turns/begin');
        expect(callsLog[1].headers['X-CSRF-Token']).toBe('csrf-123');
        expect(callsLog[1].body).toEqual({ sessionId: 'sess_1', turnId: 'turn_1', source: 'workbench', tabId: 'tab_42', attachments: [] });
        expect(callsLog[2].url).toBe('/api/ai/vfs/bash');
        expect(callsLog[2].body).toEqual({
            sessionId: 'sess_1',
            turnId: 'turn_1',
            tabId: 'tab_42',
            callId: 'c_bash',
            command: 'rg -l "sword" /worldbooks/bound',
            cwd: undefined,
        });
        expect(callsLog[3].url).toBe('/api/ai/vfs/edit');
        expect(callsLog[4].url).toBe('/api/ai/page/action');
        expect(callsLog[4].body).toEqual({
            sessionId: 'sess_1',
            tabId: 'tab_42',
            action: 'prompt_simulate',
            params: { user_message: 'draw sword' },
        });
        expect(callsLog[5].url).toBe('/api/ai/turns/finalize');
        expect(callsLog[5].body).toEqual({ sessionId: 'sess_1', turnId: 'turn_1' });

        expect(result.turnId).toBe('turn_1');
        expect(result.answer).toContain('Enabled Lore #7');
        expect(result.changes).toEqual(sampleChanges);
        expect(result.requestIds).toContain('req_abc12345');
        expect(result.toolMessages.some(m => m.role === 'assistant' && m.tool_calls?.length === 3)).toBe(true);
        expect(result.toolMessages.filter(m => m.role === 'tool')).toHaveLength(3);

        // Persisted toolMessages replay faithfully on next turn via buildAskHistory
        const replayed = buildAskHistory([
            { role: 'user', text: 'Why did sword lore not trigger? Fix it.' },
            { role: 'ai', answer: result.answer, toolMessages: result.toolMessages },
        ]);
        expect(replayed.some(m => m.role === 'assistant' && m.tool_calls?.length === 3)).toBe(true);
        expect(replayed.filter(m => m.role === 'tool')).toHaveLength(3);
        expect(replayed[replayed.length - 1]).toEqual({ role: 'assistant', content: result.answer });
    });

    test('runAsk still calls turns/finalize in finally when aborted mid-turn', async () => {
        const controller = new AbortController();
        const finalizeCalls = [];
        const partialChanges = [
            { resourceId: 'settings:power_user', path: '/settings/power_user.json', label: 'Power User', action: 'modify', unifiedDiff: '@@ -1 +1 @@\n-a: 1\n+a: 2\n' },
        ];

        const fetchFn = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (url === '/api/ai/turns/begin') {
                return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            }
            if (url === '/api/ai/vfs/edit') {
                controller.abort();
                return { ok: true, status: 200, json: async () => ({ ok: true, path: body.path, replacements: 1 }) };
            }
            if (url === '/api/ai/turns/finalize') {
                finalizeCalls.push({ body, signalAborted: init.signal?.aborted ?? false });
                return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: partialChanges }) };
            }
            throw new Error(`Unexpected fetch ${url}`);
        });

        const request = jest.fn(async () => ({
            text: '',
            calls: [{ id: 'c1', name: 'wb_edit', args: { path: '/settings/power_user.json', old_string: '1', new_string: '2' } }],
        }));

        let caught = null;
        try {
            await runAsk({
                question: 'Edit setting',
                sessionId: 'sess_abort',
                turnId: 'turn_abort',
                signal: controller.signal,
                context: { getRequestHeaders: () => ({}) },
                fetchFn,
                request,
            });
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeTruthy();
        expect(finalizeCalls).toHaveLength(1);
        expect(finalizeCalls[0].body).toEqual({ sessionId: 'sess_abort', turnId: 'turn_abort' });
        expect(finalizeCalls[0].signalAborted).toBe(false);
        expect(caught.changes).toEqual(partialChanges);
        expect(caught.turnId).toBe('turn_abort');
    });

    test('aiRequest tags ask calls with requestSource "workbench-agent" and returns usage', async () => {
        const requestToolTurn = jest.fn(async () => ({
            assistantText: 'Done.',
            toolCalls: [],
            usage: { prompt_tokens: 420, completion_tokens: 80 },
        }));

        globalThis.Luker = {
            getContext: () => ({
                extensionSettings: { workbench: {} },
                resolveTaskAi: () => ({ apiPresetName: 'ConnA', llmPresetName: 'PresetA' }),
                iterationLibrary: { runner: { requestToolTurn } },
            }),
        };

        const res = await aiRequest('ask', {
            messages: [{ role: 'user', content: 'Hi' }],
            tools: askTools({ acceptsImages: false }),
        });

        expect(requestToolTurn).toHaveBeenCalledTimes(1);
        const callOpts = requestToolTurn.mock.calls[0][2];
        expect(callOpts.requestSource).toBe(WORKBENCH_AGENT_REQUEST_SOURCE);
        expect(callOpts.includeCharacterCard).toBe(false);
        expect(res.usage).toEqual({ prompt_tokens: 420, completion_tokens: 80 });
    });

    test('ai-vfs-turn-v1 Undo handler calls /api/ai/turns/revert and surfaces structured conflicts without marking undone', async () => {
        let serverResponse = { ok: true, reverted: ['wb_entry:Lore#7'], skippedNoop: [], conflicts: [] };
        const fetchFn = jest.fn(async (url, init = {}) => {
            expect(url).toBe('/api/ai/turns/revert');
            expect(init.method).toBe('POST');
            expect(init.headers['X-CSRF-Token']).toBe('tok-u');
            return { ok: true, status: 200, json: async () => serverResponse };
        });

        const ctx = {
            getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok-u' }),
            aiBridge: { getTabId: () => 'tab_u' },
        };
        const onReverted = jest.fn();
        const history = createHistory({
            getContext: () => ctx,
            fetchFn,
            undoHandlers: {
                [AI_VFS_TURN_UNDO_KIND]: createAiVfsTurnUndoHandler({
                    getContext: () => ctx,
                    fetchFn,
                    onReverted,
                }),
            },
        });

        // Case 1: clean revert
        const id1 = history.record({
            ws: 'ask',
            title: 'Enabled Lore #7',
            undoKind: AI_VFS_TURN_UNDO_KIND,
            undoData: { turnId: 'turn_ok' },
        });
        expect(history.canUndo(id1)).toBe(true);
        const res1 = await history.undo(id1);
        expect(res1.restored).toBe(1);
        expect(onReverted).toHaveBeenCalledTimes(1);
        expect(history.list().find(e => e.id === id1)?.undone).toBe(true);

        // Case 2: conflict leaves entry NOT undone and exposes conflict details
        serverResponse = {
            ok: false,
            reverted: [],
            skippedNoop: [],
            conflicts: [
                { resourceId: 'card:Alice.png', path: '/character/by-avatar/Alice.png/card.json', label: 'Alice', reason: 'Line 12 modified concurrently' },
            ],
        };
        const id2 = history.record({
            ws: 'ask',
            title: 'Edited Alice',
            undoKind: AI_VFS_TURN_UNDO_KIND,
            undoData: { turnId: 'turn_conflict' },
        });
        let conflictErr = null;
        try {
            await history.undo(id2);
        } catch (err) {
            conflictErr = err;
        }
        expect(conflictErr).toBeTruthy();
        expect(conflictErr.conflicts).toHaveLength(1);
        expect(conflictErr.message).toContain('Alice');
        expect(conflictErr.message).toContain('Line 12 modified concurrently');
        expect(history.list().find(e => e.id === id2)?.undone).toBe(false);

        // Direct revertAiVfsTurn helper check
        const direct = await revertAiVfsTurn({ turnId: 'turn_conflict', context: ctx, fetchFn });
        expect(direct.ok).toBe(false);
        expect(direct.conflicts).toHaveLength(1);
    });

    test('Ask page marks chat body with data-luker-ai-ignore-interact, renders inline diff + Undo, and supports show({ draft, seedPrompt, hideSeedFromUi, autoSend })', async () => {
        const storedSessions = new Map();
        const sessions = {
            list: jest.fn(async () => [...storedSessions.values()]),
            get: jest.fn(async (id) => (storedSessions.has(id) ? JSON.parse(JSON.stringify(storedSessions.get(id))) : null)),
            create: jest.fn(async (fields) => {
                const s = { id: `s_${storedSessions.size + 1}`, turns: [], updatedAt: Date.now(), ...fields };
                storedSessions.set(s.id, JSON.parse(JSON.stringify(s)));
                return JSON.parse(JSON.stringify(s));
            }),
            update: jest.fn(async (id, patch) => {
                const cur = storedSessions.get(id);
                if (!cur) return null;
                const next = { ...cur, ...patch, updatedAt: Date.now() };
                storedSessions.set(id, JSON.parse(JSON.stringify(next)));
                return JSON.parse(JSON.stringify(next));
            }),
            remove: jest.fn(async (id) => { storedSessions.delete(id); }),
        };

        const changes = [
            {
                resourceId: 'wb_entry:Lore#3',
                path: '/worldbooks/all/Lore/entries/3.json',
                label: 'Lore #3',
                action: 'modify',
                unifiedDiff: '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n',
            },
        ];

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes }) };
            if (url === '/api/ai/turns/revert') return { ok: true, status: 200, json: async () => ({ ok: true, reverted: ['wb_entry:Lore#3'], skippedNoop: [], conflicts: [] }) };
            return { ok: true, status: 200, json: async () => ({}) };
        });

        const ctx = {
            getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok' }),
            aiBridge: { getTabId: () => 'tab_ui', flushPendingWrites: jest.fn(async () => {}) },
        };
        const history = createHistory(makeMemoryStorage(), {
            undoHandlers: {
                [AI_VFS_TURN_UNDO_KIND]: createAiVfsTurnUndoHandler({ getContext: () => ctx }),
            },
        });

        const openReqSpy = jest.fn(async () => {});
        const app = {
            sessions,
            history,
            snapshot: () => ({ chat: { label: 'Alice', floors: 3 }, card: { name: 'Alice', books: ['Lore'] }, preset: { name: 'Default' } }),
            settings: () => ({ ask: {} }),
            suggestions: () => [],
            toast: jest.fn(),
            go: jest.fn(),
            saveSettings: jest.fn(),
            source: {
                getContext: () => ctx,
                listRequests: async () => [],
                frontendLogCount: async () => 0,
                debugLoggingOn: () => true,
                openRequestInspector: openReqSpy,
                resolveAskBudget: () => ({ maxContext: 1000000, maxTokens: 65535, acceptsImages: true }),
                aiRequest: jest.fn(async () => ({
                    text: 'Updated Lore #3 per request req_xyz999.',
                    calls: [],
                    usage: { prompt_tokens: 800, completion_tokens: 40 },
                })),
            },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);

        // Chat body carries ignore-interact attribute
        const chatBody = page.el.querySelector('.wb-chat-body');
        expect(chatBody?.getAttribute('data-luker-ai-ignore-interact')).toBe('true');

        // show() with hidden seedPrompt + autoSend returns { opened: true }
        const openHandle = await page.show({
            seedPrompt: 'Hidden system-seeded merge prompt',
            hideSeedFromUi: true,
            autoSend: true,
        });
        expect(openHandle).toEqual({ opened: true });

        await waitFor(() => Boolean(page.el.querySelector('.wb-diff-card')));

        // Hidden seed prompt is not displayed as a visible user bubble
        expect(page.el.querySelectorAll('.wb-msg-me')).toHaveLength(0);
        // Inline diff card rendered with collapsible diff and Undo button
        expect(page.el.querySelector('.wb-diff-card')?.textContent).toContain('Lore #3');
        expect(page.el.querySelector('.wb-diff-pre')?.textContent).toContain('+new');
        // Auto-linked Request Inspector chip works
        const reqBtn = page.el.querySelector('.wb-req-link');
        expect(reqBtn?.textContent).toContain('req_xyz999');
        reqBtn.click();
        await flushMicrotasks();
        expect(openReqSpy).toHaveBeenCalledWith('req_xyz999');

        // Clicking inline Undo invokes /api/ai/turns/revert
        const undoBtn = page.el.querySelector('.wb-diff-undo-btn');
        expect(undoBtn).toBeTruthy();
        undoBtn.click();
        await waitFor(() => page.el.querySelector('.wb-diff-card')?.classList.contains('is-undone'));

        // No legacy redaction or sources checkboxes
        expect(page.el.querySelector('[data-field-key="qaRedact"]')).toBeNull();
        expect(page.el.textContent).not.toContain('Show me before sending');

        page.destroy();
    });

    test('resolveAskBudget honors built-in preset, named stored preset via ctx.presets.getStored, and API source image inlining capability', () => {
        // 1) Built-in preset luker:builtin:plugin-only must NOT fall back to main RP chatCompletionSettings (32000 / 1024)
        const builtinCtx = {
            mainApi: 'openai',
            extensionSettings: { workbench: {} },
            chatCompletionSettings: {
                openai_max_context: 32000,
                openai_max_tokens: 1024,
                chat_completion_source: 'openai',
                openai_model: 'gpt-4o',
                media_inlining: true,
            },
            resolveTaskAi: () => ({ apiPresetName: '', llmPresetName: 'luker:builtin:plugin-only' }),
            presets: {
                builtins: {
                    getSync: jest.fn(() => ({
                        openai_max_context: 1000000,
                        openai_max_tokens: 65535,
                        media_inlining: true,
                    })),
                },
                getStored: jest.fn(),
                getLive: jest.fn(),
            },
        };
        expect(resolveAskBudget(builtinCtx)).toEqual({
            maxContext: 1000000,
            maxTokens: 65535,
            acceptsImages: true,
            acceptsFiles: true,
        });
        expect(builtinCtx.presets.builtins.getSync).toHaveBeenCalledWith('luker:builtin:plugin-only');

        // 2) Named stored preset via ctx.presets.getStored({ collection: 'openai', name })
        const storedCtx = {
            mainApi: 'openai',
            extensionSettings: { workbench: {} },
            chatCompletionSettings: {
                openai_max_context: 32000,
                openai_max_tokens: 1024,
                chat_completion_source: 'openai',
                openai_model: 'gpt-4o',
                media_inlining: true,
            },
            resolveTaskAi: () => ({ apiPresetName: 'NonImageSourceProfile', llmPresetName: 'MyAuditPreset' }),
            presets: {
                getStored: jest.fn(() => ({
                    body: { openai_max_context: 128000, openai_max_tokens: 8192, media_inlining: true },
                })),
            },
            connectionProfiles: {
                // 3) API source without protocol-level image inlining support (ai21) disables acceptsImages even when media_inlining is true
                resolve: jest.fn(() => ({
                    requestApi: 'openai',
                    apiSettingsOverride: {
                        chat_completion_source: 'ai21',
                    },
                })),
            },
        };
        const storedBudget = resolveAskBudget(storedCtx);
        expect(storedCtx.presets.getStored).toHaveBeenCalledWith({ collection: 'openai', name: 'MyAuditPreset' });
        expect(storedBudget).toEqual({
            maxContext: 128000,
            maxTokens: 8192,
            acceptsImages: false,
            acceptsFiles: false,
        });
    });

    test('postAiJson preserves actionable payload.message alongside payload.error code on non-2xx /api/ai/* responses', async () => {
        const seenMessages = [];
        const fetchFn = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            if (url === '/api/ai/vfs/write') {
                return {
                    ok: false,
                    status: 400,
                    json: async () => ({
                        error: 'invalid_argument',
                        message: 'EINVAL: Invalid or empty JSON for mounted resource /preset/openai/Test.json',
                    }),
                };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });

        let round = 0;
        const res = await runAsk({
            question: 'Write preset',
            sessionId: 'sess_err_detail',
            turnId: 'turn_err_detail',
            fetchFn,
            context: { getRequestHeaders: () => ({}) },
            request: async (outbound) => {
                seenMessages.push(JSON.parse(JSON.stringify(outbound)));
                round += 1;
                if (round === 1) {
                    return {
                        text: '',
                        calls: [{ id: 'w1', name: 'wb_write', args: { path: '/preset/openai/Test.json', content: '' } }],
                    };
                }
                return { text: 'Noted the JSON validation error.', calls: [] };
            },
        });

        expect(res.answer).toBe('Noted the JSON validation error.');
        const toolMsg = seenMessages[1].find(m => m.role === 'tool' && m.tool_call_id === 'w1');
        expect(toolMsg.content).toContain('invalid_argument');
        expect(toolMsg.content).toContain('EINVAL: Invalid or empty JSON for mounted resource /preset/openai/Test.json');
    });

    test('Ask page displays intermediate model text live and after completion, and locks chips/undo controls across concurrent writes', async () => {
        const origFetch = globalThis.fetch;
        let resolveReadGate;
        let readStartedResolve;
        const readStarted = new Promise((r) => { readStartedResolve = r; });
        let resolveRevertGate;
        let revertCalls = 0;

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') {
                return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            }
            if (url === '/api/ai/vfs/read') {
                readStartedResolve();
                await new Promise((r) => { resolveReadGate = r; });
                return { ok: true, status: 200, json: async () => ({ path: body.path, content: '{"ok":true}', truncated: false }) };
            }
            if (url === '/api/ai/turns/finalize') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        turnId: body.turnId,
                        changes: [{ resourceId: 'r1', path: '/a.json', label: 'A', action: 'modify', unifiedDiff: '@@ -1 +1 @@\n-old\n+new' }],
                    }),
                };
            }
            if (url === '/api/ai/turns/revert') {
                revertCalls += 1;
                await new Promise((r) => { resolveRevertGate = r; });
                return { ok: true, status: 200, json: async () => ({ ok: true, reverted: ['r1'], skippedNoop: [], conflicts: [] }) };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });

        try {
            const storedSessions = new Map();
            const sessions = {
                list: jest.fn(async () => [...storedSessions.values()].map(s => JSON.parse(JSON.stringify(s)))),
                get: jest.fn(async (id) => (storedSessions.has(id) ? JSON.parse(JSON.stringify(storedSessions.get(id))) : null)),
                create: jest.fn(async (fields) => {
                    const s = { id: `s_${storedSessions.size + 1}`, turns: [], updatedAt: Date.now(), ...fields };
                    storedSessions.set(s.id, JSON.parse(JSON.stringify(s)));
                    return JSON.parse(JSON.stringify(s));
                }),
                update: jest.fn(async (id, patch) => {
                    const cur = storedSessions.get(id);
                    if (!cur) return null;
                    const next = { ...cur, ...patch, updatedAt: Date.now() };
                    storedSessions.set(id, JSON.parse(JSON.stringify(next)));
                    return JSON.parse(JSON.stringify(next));
                }),
                remove: jest.fn(async (id) => { storedSessions.delete(id); }),
            };
            const writeBusyListeners = new Set();
            let writeBusy = false;
            const setWriteBusy = (val) => {
                writeBusy = val;
                for (const fn of writeBusyListeners) fn(val);
            };

            let round = 0;
            const app = {
                sessions,
                snapshot: () => ({ chat: { chatId: 'c1', label: 'Chat 1', floors: 2 }, card: { name: 'Alice', books: [] }, preset: { name: 'P1' }, connection: 'OpenAI' }),
                settings: () => ({ ask: {} }),
                suggestions: () => [],
                saveSettings: jest.fn(),
                go: jest.fn(),
                toast: jest.fn(),
                isWriteBusy: () => writeBusy,
                subscribeWriteBusy: (fn) => {
                    writeBusyListeners.add(fn);
                    return () => writeBusyListeners.delete(fn);
                },
                runExclusiveWrite: async (fn) => {
                    if (writeBusy) return { busy: true, value: null };
                    setWriteBusy(true);
                    try {
                        return { busy: false, value: await fn() };
                    } finally {
                        setWriteBusy(false);
                    }
                },
                source: {
                    listRequests: async () => [],
                    frontendLogCount: async () => 0,
                    debugLoggingOn: () => true,
                    aiRequest: jest.fn(async () => {
                        round += 1;
                        if (round === 1) {
                            return {
                                text: 'Checking config before applying fix.',
                                calls: [{ id: 'r_1', name: 'wb_read', args: { path: '/a.json' } }],
                            };
                        }
                        return { text: 'All done with the config fix.', calls: [] };
                    }),
                },
            };

            const page = createAskPage(app);
            document.body.appendChild(page.el);
            await page.show();
            await flushMicrotasks();

            const textarea = page.el.querySelector('textarea.wb-input');
            const sendBtn = page.el.querySelector('button.wb-send');
            textarea.value = 'Fix config';
            sendBtn.click();

            await readStarted;
            await flushMicrotasks();

            expect(page.el.querySelector('.wb-iter-rounds.is-live')?.textContent).toContain('Checking config before applying fix.');
            expect(sendBtn.disabled).toBe(true);
            expect(textarea.disabled).toBe(true);
            const chips = [...page.el.querySelectorAll('.wb-chip')];
            expect(chips.length).toBeGreaterThan(0);
            expect(chips.every(c => c.disabled)).toBe(true);

            resolveReadGate();
            await waitFor(() => page.el.textContent.includes('All done with the config fix.') && !page.el.querySelector('.wb-reads.is-live'));

            expect(page.el.textContent).toContain('Checking config before applying fix.');
            expect(page.el.textContent).toContain('All done with the config fix.');
            expect(page.el.querySelector('.wb-saved-trace.is-round')).not.toBeNull();
            expect(chips.every(c => !c.disabled)).toBe(true);

            const undoBtn = page.el.querySelector('.wb-diff-undo-btn');
            expect(undoBtn).not.toBeNull();
            undoBtn.click();
            const liveUndoBtn = page.el.querySelector('.wb-diff-undo-btn');
            expect(liveUndoBtn?.disabled).toBe(true);
            liveUndoBtn?.click();
            await flushMicrotasks();
            expect(revertCalls).toBe(1);

            resolveRevertGate();
            await waitFor(() => page.el.querySelector('.wb-diff-card')?.classList.contains('is-undone'));

            page.destroy();
        } finally {
            globalThis.fetch = origFetch;
        }
    });

    test('shared button and segmented primitives auto-lock async clicks and respect external disabled locks', async () => {
        let resolveBtn;
        let btnClicks = 0;
        const b = button('Apply', () => new Promise((r) => {
            btnClicks += 1;
            resolveBtn = r;
        }));
        document.body.appendChild(b);

        b.click();
        expect(btnClicks).toBe(1);
        expect(b.disabled).toBe(true);
        expect(b.getAttribute('aria-busy')).toBe('true');
        b.click();
        expect(btnClicks).toBe(1);

        setButtonExternalDisabled(b, true);
        resolveBtn();
        await flushMicrotasks();
        expect(b.disabled).toBe(true);
        setButtonExternalDisabled(b, false);
        expect(b.disabled).toBe(false);
        b.remove();

        let resolveSeg;
        let segCalls = 0;
        const seg = segmented(
            [{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }],
            'off',
            () => new Promise((r) => {
                segCalls += 1;
                resolveSeg = r;
            }),
        );
        document.body.appendChild(seg);
        const segBtns = [...seg.querySelectorAll('.lw-seg-btn')];
        segBtns[1].click();
        expect(segCalls).toBe(1);
        expect(segBtns.every(el => el.disabled)).toBe(true);
        segBtns[1].click();
        expect(segCalls).toBe(1);

        resolveSeg();
        await flushMicrotasks();
        expect(segBtns.every(el => !el.disabled)).toBe(true);
        seg.remove();
    });
});
