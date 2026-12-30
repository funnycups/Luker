// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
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
import { aiRequest, resolveAskBudget } from '../../public/scripts/extensions/workbench/source-luker.js';

describe('Unified Workbench Agent loop, tools, and turn lifecycle', () => {
    let origFetch;
    let origLuker;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        origLuker = globalThis.Luker;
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
});
