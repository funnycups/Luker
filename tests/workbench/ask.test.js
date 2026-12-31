// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { createTestResolveTaskAi } from '../_mock-task-ai.js';
import {
    WORKBENCH_AGENT_REQUEST_SOURCE,
    askSystemPrompt,
    askTools,
    runAsk,
    readsSummary,
    readLabel,
    buildAskHistory,
    extractAskProcessRounds,
    formatAskTurnCopyText,
    hasAskTurnCopyText,
    sanitizeReplayableToolMessages,
    UNIFIED_ASK_TOOL_NAMES,
} from '../../public/scripts/extensions/workbench/model/ask.js';
import {
    createAskSessionController,
    scopeKey,
} from '../../public/scripts/extensions/workbench/model/ask-session-controller.js';
import { attribute, groupByGeneration, describeRequest } from '../../public/scripts/lib/request-attribution.js';
import { aiRequest, listAiChoices } from '../../public/scripts/extensions/workbench/source-luker.js';

function makeAiFetchMock({ onBash = null, onRead = null, changes = [] } = {}) {
    return jest.fn(async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : {};
        if (url === '/api/ai/turns/begin') {
            return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
        }
        if (url === '/api/ai/turns/finalize') {
            return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes }) };
        }
        if (url === '/api/ai/vfs/bash') {
            const payload = typeof onBash === 'function'
                ? await onBash(body)
                : { exitCode: 0, stdout: 'ok\n', stderr: '', totalBytes: 3, totalLines: 1 };
            return { ok: true, status: 200, json: async () => payload };
        }
        if (url === '/api/ai/vfs/read') {
            const payload = typeof onRead === 'function'
                ? await onRead(body)
                : { path: body.path, offset: 1, limit: 300, totalLines: 1, content: '1 | {}' };
            return { ok: true, status: 200, json: async () => payload };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });
}

describe('workbench unified Ask model & request attribution', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        delete globalThis.Luker;
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        delete globalThis.Luker;
        jest.restoreAllMocks();
    });

    test('buildAskHistory omits failed turns with empty answer and replays toolMessages', () => {
        const history = buildAskHistory([
            { role: 'user', text: 'First question' },
            {
                role: 'ai',
                answer: 'First answer',
                toolMessages: [
                    { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'wb_read', arguments: '{"path":"/env.json"}' } }] },
                    { role: 'tool', tool_call_id: 'tc1', content: '{"path":"/env.json"}' },
                ],
            },
            { role: 'user', text: 'Failed question' },
            { role: 'ai', answer: '', error: 'Could not ask: 500' },
            { role: 'user', text: 'Empty answer question' },
            { role: 'ai', answer: '' },
            { role: 'user', text: 'Second question' },
            { role: 'ai', answer: 'Second answer' },
        ]);

        expect(history).toEqual([
            { role: 'user', content: 'First question' },
            { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'wb_read', arguments: '{"path":"/env.json"}' } }] },
            { role: 'tool', tool_call_id: 'tc1', content: '{"path":"/env.json"}' },
            { role: 'assistant', content: 'First answer' },
            { role: 'user', content: 'Second question' },
            { role: 'assistant', content: 'Second answer' },
        ]);
        expect(history.some(m => m.role === 'assistant' && m.content === '' && !m.tool_calls)).toBe(false);
    });

    test('request attribution resolves explicit workbench-agent source deterministically and groups generations', () => {
        expect(attribute({ explicitSource: WORKBENCH_AGENT_REQUEST_SOURCE })).toEqual({
            kind: 'workbench',
            source: 'workbench-agent',
            label: '工作台',
            guessed: false,
        });
        expect(attribute({
            searchText: 'openai gpt-4o 这是连接测试。调用 wb_ok 工具一次，不要输出别的。 测试连接',
        })).toEqual({ kind: 'workbench', label: '工作台', guessed: true });
        expect(attribute({ id: 'a' }, { mainReplyIds: new Set(['a']) }).guessed).toBe(false);
        expect(attribute({ messageCount: 30 }).kind).toBe('main');
        expect(attribute({ messageCount: 2 }).kind).toBe('other');

        const g = groupByGeneration([{ timestamp: 0, durationMs: 1000 }, { timestamp: 5000 }, { timestamp: 500000 }]);
        expect(g).toHaveLength(2);
        expect(g[1].items).toHaveLength(2);
        const d = describeRequest({ id: 'x', timestamp: 0, status: 'error', httpStatus: 429, error: 'rate' });
        expect(d.status).toContain('429');
    });

    test('listAiChoices preserves presets when connectionProfiles.list() throws and surfaces error', async () => {
        globalThis.Luker = {
            getContext: () => ({
                connectionProfiles: {
                    list: () => { throw new Error('Connection resolver failed'); },
                },
                getPresetManager: () => ({
                    getAllPresets: () => ['plugin-only', 'Default'],
                }),
                extensionSettings: {},
            }),
        };

        const choices = await listAiChoices();
        expect(choices.connections).toEqual([]);
        expect(choices.presets).toEqual(['plugin-only', 'Default']);
        expect(choices.errors?.connections).toContain('Connection resolver failed');
    });

    test('askSystemPrompt returns non-empty prompt and readLabel maps all 11 unified tools', () => {
        const prompt = askSystemPrompt();
        expect(typeof prompt).toBe('string');
        expect(prompt.trim().length).toBeGreaterThan(0);
        for (const toolName of UNIFIED_ASK_TOOL_NAMES) {
            const label = readLabel(toolName);
            expect(typeof label).toBe('string');
            expect(label.length).toBeGreaterThan(0);
            expect(label).not.toBe(toolName);
        }
        expect(readsSummary([{ name: 'wb_bash', args: {}, chars: 10 }]).length).toBeGreaterThan(0);
    });

    test('runAsk preserves raw reasoning, unified signature, and extra_content across tool rounds and extracts requestIds', async () => {
        const seen = [];
        const rawReasoning = '  step 1: check logs\n  step 2: verify 429  \n';
        const fetchFn = makeAiFetchMock({
            onBash: async () => ({ exitCode: 0, stdout: '{"id":"req_429err","status":"error"}\n', stderr: '', totalBytes: 36, totalLines: 1 }),
        });
        const script = [
            {
                text: 'Checking logs',
                reasoning: rawReasoning,
                reasoningBlocks: [{ type: 'thinking', thinking: 'abc', signature: 'sig-1' }],
                reasoningDetails: [{ type: 'reasoning.text', text: 'abc' }],
                calls: [{
                    id: 'c1',
                    name: 'wb_bash',
                    args: { command: 'head -n 5 /runtime/requests/index.jsonl' },
                    signature: 'gem-sig-1',
                    extra_content: { google: { thought_signature: 'proxy-sig-1' } },
                }],
            },
            {
                text: 'Found rate limit in req_429err.',
                calls: [],
            },
        ];
        const res = await runAsk({
            question: 'Why 429?',
            fetchFn,
            context: { getRequestHeaders: () => ({}) },
            request: async (messages) => {
                seen.push(structuredClone(messages));
                return script.shift();
            },
        });
        expect(res.answer).toBe('Found rate limit in req_429err.');
        expect(res.requestIds).toContain('req_429err');
        const assistantTurn = seen[1].find(m => m.role === 'assistant');
        // Reasoning must be preserved verbatim without .trim()
        expect(assistantTurn.reasoning).toBe(rawReasoning);
        expect(assistantTurn.reasoning_blocks).toEqual([{ type: 'thinking', thinking: 'abc', signature: 'sig-1' }]);
        expect(assistantTurn.reasoning_details).toEqual([{ type: 'reasoning.text', text: 'abc' }]);
        expect(assistantTurn.tool_calls[0].signature).toBe('gem-sig-1');
        expect(assistantTurn.tool_calls[0].thoughtSignature).toBeUndefined();
        expect(assistantTurn.tool_calls[0].extra_content).toEqual({ google: { thought_signature: 'proxy-sig-1' } });
    });

    test('aiRequest for ask tags requestSource workbench-agent, omits character card, and normalizes signature/raw reasoning', async () => {
        const rawReasoning = '\n  keep leading & trailing spaces  ';
        const runnerMock = jest.fn(async () => ({
            assistantText: 'ok',
            reasoning: rawReasoning,
            usage: { prompt_tokens: 120, completion_tokens: 30 },
            toolCalls: [
                { id: 't1', name: 'wb_read', args: { path: '/env.json' }, raw: { thoughtSignature: 'gem-ts-9', extra_content: { google: { thought_signature: 'ec-1' } } } },
                { id: 't2', name: 'wb_bash', args: { command: 'ls' }, raw: { signature: 'or-sig-2' } },
            ],
        }));
        globalThis.Luker = {
            getContext: () => ({
                iterationLibrary: { runner: { requestToolTurn: runnerMock } },
                extensionSettings: {},
                resolveTaskAi: createTestResolveTaskAi(),
            }),
        };

        const out = await aiRequest('ask', {
            messages: [{ role: 'user', content: 'hi' }],
            tools: askTools({ acceptsImages: false }),
        });
        expect(runnerMock).toHaveBeenCalledTimes(1);
        const callOpts = runnerMock.mock.calls[0][2];
        expect(callOpts.includeCharacterCard).toBe(false);
        expect(callOpts.requestSource).toBe(WORKBENCH_AGENT_REQUEST_SOURCE);
        expect(out.reasoning).toBe(rawReasoning);
        expect(out.usage).toEqual({ prompt_tokens: 120, completion_tokens: 30 });
        expect(out.calls[0].signature).toBe('gem-ts-9');
        expect(out.calls[0].thoughtSignature).toBeUndefined();
        expect(out.calls[0].extra_content).toEqual({ google: { thought_signature: 'ec-1' } });
        expect(out.calls[1].signature).toBe('or-sig-2');
        expect(out.calls[1].thoughtSignature).toBeUndefined();
    });

    test('runAsk returns per-call schema error for invalid args while running valid sibling calls', async () => {
        const seen = [];
        const fetchFn = makeAiFetchMock();
        let round = 0;
        const res = await runAsk({
            question: 'Check env',
            fetchFn,
            context: { getRequestHeaders: () => ({}) },
            request: async (messages) => {
                seen.push(structuredClone(messages));
                round += 1;
                if (round === 1) {
                    return {
                        text: '',
                        calls: [
                            { id: 'bad1', name: 'wb_read', args: { path: '/env.json', limit: null } },
                            { id: 'good1', name: 'wb_bash', args: { command: 'ls /' } },
                        ],
                    };
                }
                return { text: 'Checked.', calls: [] };
            },
        });
        expect(res.answer).toBe('Checked.');
        const badToolMsg = seen[1].find(m => m.role === 'tool' && m.tool_call_id === 'bad1');
        const goodToolMsg = seen[1].find(m => m.role === 'tool' && m.tool_call_id === 'good1');
        expect(badToolMsg.content).toContain('error');
        expect(goodToolMsg.content).toContain('"exitCode": 0');
    });

    test('runAsk checks signal.aborted right after request() resolves and between tool calls', async () => {
        // 1) Aborted while request() is in flight -> throws Stopped without running VFS calls
        const ac1 = new AbortController();
        const bashSpy = jest.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
        const fetch1 = makeAiFetchMock({ onBash: bashSpy });
        await expect(runAsk({
            question: 'Check abort after request',
            fetchFn: fetch1,
            context: { getRequestHeaders: () => ({}) },
            signal: ac1.signal,
            request: async () => {
                ac1.abort();
                return { text: '', calls: [{ id: 'c1', name: 'wb_bash', args: { command: 'ls' } }] };
            },
        })).rejects.toThrow(/Stopped/);
        expect(bashSpy).not.toHaveBeenCalled();

        // 2) Aborted while first tool is running -> stops before second tool and onStep
        const ac2 = new AbortController();
        const onStep = jest.fn();
        const readSpy = jest.fn(async () => ({ path: '/env.json', content: '' }));
        const fetch2 = makeAiFetchMock({
            onBash: async () => {
                ac2.abort();
                return { exitCode: 0, stdout: '', stderr: '' };
            },
            onRead: readSpy,
        });
        await expect(runAsk({
            question: 'Check abort during tools',
            fetchFn: fetch2,
            context: { getRequestHeaders: () => ({}) },
            signal: ac2.signal,
            onStep,
            request: async () => ({
                text: '',
                calls: [
                    { id: 'c1', name: 'wb_bash', args: { command: 'ls' } },
                    { id: 'c2', name: 'wb_read', args: { path: '/env.json' } },
                ],
            }),
        })).rejects.toThrow(/Stopped/);
        expect(readSpy).not.toHaveBeenCalled();
        expect(onStep).not.toHaveBeenCalled();
    });

    test('ask session controller guards concurrent deletion in beginSend() and increments selectionVersion on scope change even when session is null', async () => {
        function deferred() {
            let resolve;
            const promise = new Promise((r) => { resolve = r; });
            return { promise, resolve };
        }

        // 1) Scope change while session === null and store.create is pending:
        //    syncScopeChange must increment selectionVersion so Chat B isn't stuck busy or hijacked.
        let activeScope = { scope: 'chat', target: { is_group: false, avatar_url: 'a.png', file_name: 'chatA.jsonl' } };
        const createStarted = deferred();
        const createGate = deferred();
        const byId = new Map();
        const storeA = {
            get: jest.fn(async (id) => (byId.has(id) ? structuredClone(byId.get(id)) : null)),
            create: jest.fn(async (fields) => {
                createStarted.resolve();
                await createGate.promise;
                const s = { id: 'sess_A', kind: 'ask', title: 'From A', turns: [], updatedAt: Date.now(), ...fields };
                byId.set(s.id, s);
                return structuredClone(s);
            }),
            update: jest.fn(async (id, patch) => {
                const cur = byId.get(id);
                if (!cur) return null;
                const next = { ...cur, ...structuredClone(patch) };
                byId.set(id, next);
                return structuredClone(next);
            }),
        };

        const ctrl = createAskSessionController({
            store: storeA,
            currentScope: () => activeScope,
            activeContextKey: () => scopeKey(activeScope),
            isScopeInCurrentContext: (sOpts) => scopeKey(sOpts) === scopeKey(activeScope),
        });

        const versionBefore = ctrl.getSelectionVersion();
        const sendPromise = ctrl.beginSend({
            question: 'Question in Chat A',
            hasAnyContent: true,
        });
        await createStarted.promise;
        expect(ctrl.isBusy()).toBe(true);

        // Switch to Chat B while session === null and store.create is still pending
        activeScope = { scope: 'chat', target: { is_group: false, avatar_url: 'b.png', file_name: 'chatB.jsonl' } };
        const scopeRes = ctrl.syncScopeChange();
        expect(scopeRes.changed).toBe(true);
        expect(ctrl.getSelectionVersion()).toBe(versionBefore + 1);
        expect(ctrl.isBusy()).toBe(false);

        // Chat A's store.create resolves; it must NOT hijack Chat B's empty view
        createGate.resolve();
        const handleA = await sendPromise;
        expect(handleA.ok).toBe(true);
        expect(handleA.isViewingOwner()).toBe(false);
        expect(ctrl.getSession()).toBeNull();
        expect(ctrl.getRecentSessions()).toEqual([]);
        expect(ctrl.isBusy()).toBe(false);
        handleA.finish();

        // 2) Concurrent deletion before store.update(userTurn) returns null -> exits cleanly without acquiring an active run
        const existing = { id: 'del_sess', kind: 'ask', title: 'Soon deleted', turns: [], updatedAt: Date.now() };
        const storeDel = {
            get: jest.fn(async () => structuredClone(existing)),
            create: jest.fn(async () => structuredClone(existing)),
            update: jest.fn(async () => null),
        };
        const ctrl2 = createAskSessionController({
            store: storeDel,
            currentScope: () => activeScope,
            activeContextKey: () => scopeKey(activeScope),
            isScopeInCurrentContext: (sOpts) => scopeKey(sOpts) === scopeKey(activeScope),
        });
        const picked = await ctrl2.selectHistorySession('del_sess');
        expect(picked.stale).toBe(false);
        expect(ctrl2.getSession()?.id).toBe('del_sess');

        const sendRes = await ctrl2.beginSend({
            question: 'After delete',
            hasAnyContent: true,
        });
        expect(sendRes.ok).toBe(false);
        expect(sendRes.persisted).toBe(false);
        expect(ctrl2.activeRunForSession('del_sess')).toBeNull();
        expect(ctrl2.isBusy()).toBe(false);
    });

    test('ask session controller locks existing session pre-run via pendingSessions and bails prepareRegenerate() when store.update returns null', async () => {
        function deferred() {
            let resolve;
            const promise = new Promise((r) => { resolve = r; });
            return { promise, resolve };
        }

        const activeScope = { scope: 'chat', target: { is_group: false, avatar_url: 'a.png', file_name: 'chat1.jsonl' } };
        const byId = new Map();
        const existing = {
            id: 'ask_existing',
            kind: 'ask',
            title: 'Existing Ask',
            updatedAt: Date.now(),
            turns: [
                { role: 'user', text: 'First Q', at: 1 },
                { role: 'ai', answer: 'First A', reads: [], at: 2 },
            ],
        };
        byId.set(existing.id, structuredClone(existing));

        const getStarted = deferred();
        const getGate = deferred();
        let holdNextGet = false;
        const updateSpy = jest.fn(async (id, patch) => {
            const cur = byId.get(id);
            if (!cur) return null;
            const next = { ...cur, ...structuredClone(patch), updatedAt: Date.now() };
            byId.set(id, next);
            return structuredClone(next);
        });

        const store = {
            get: jest.fn(async (id) => {
                if (holdNextGet) {
                    holdNextGet = false;
                    getStarted.resolve();
                    await getGate.promise;
                }
                return byId.has(id) ? structuredClone(byId.get(id)) : null;
            }),
            create: jest.fn(async (fields) => ({ id: 'unexpected', turns: [], ...fields })),
            update: updateSpy,
        };

        const ctrl = createAskSessionController({
            store,
            currentScope: () => activeScope,
            activeContextKey: () => scopeKey(activeScope),
            isScopeInCurrentContext: (sOpts) => scopeKey(sOpts) === scopeKey(activeScope),
        });

        await ctrl.selectHistorySession(existing.id);
        expect(ctrl.getSession()?.id).toBe(existing.id);

        holdNextGet = true;
        const firstSendPromise = ctrl.beginSend({
            question: 'Second Q',
            hasAnyContent: true,
        });
        await getStarted.promise;

        // Existing session must lock immediately while pre-run store.get() is pending
        expect(ctrl.isBusy()).toBe(true);

        // Concurrent second beginSend() must be rejected without touching the store
        const concurrentRes = await ctrl.beginSend({
            question: 'Duplicate Q',
            hasAnyContent: true,
        });
        expect(concurrentRes).toEqual({ ok: false, persisted: false });
        expect(updateSpy).not.toHaveBeenCalled();

        // Release store.get(): first send persists user turn, promotes lock to activeRuns, and releases on finish()
        getGate.resolve();
        const handle = await firstSendPromise;
        expect(handle.ok).toBe(true);
        expect(ctrl.isBusy()).toBe(true);
        expect(ctrl.activeRunForSession(existing.id)).toBe(handle.run);
        await handle.saveTo({
            turns: [
                ...ctrl.getSession().turns,
                { role: 'ai', status: 'completed', answer: 'Second A', reads: [], at: 4 },
            ],
        });
        handle.finish();
        expect(ctrl.isBusy()).toBe(false);
        expect(byId.get(existing.id).turns).toHaveLength(4);

        // prepareRegenerate() must bail cleanly and release pendingSessions when store.update returns null
        updateSpy.mockResolvedValueOnce(null);
        const regenRes = await ctrl.prepareRegenerate();
        expect(regenRes).toEqual({ ok: false, readyToSend: false, strippedPersisted: false });
        expect(ctrl.isBusy()).toBe(false);
        expect(ctrl.getSession().turns).toHaveLength(4);
    });

    test('sanitizeReplayableToolMessages drops dangling tool calls and buildAskHistory preserves completed tool chains from interrupted/failed turns', () => {
        const sanitized = sanitizeReplayableToolMessages([
            { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'wb_read', arguments: '{"path":"/env.json"}' } }] },
            { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
            { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'wb_bash', arguments: '{"command":"ls"}' } }] },
        ]);
        expect(sanitized).toHaveLength(2);
        expect(sanitized[0].tool_calls[0].id).toBe('c1');
        expect(sanitized[1].tool_call_id).toBe('c1');

        const history = buildAskHistory([
            { role: 'user', text: 'Inspect and fix the bug' },
            {
                role: 'ai',
                status: 'error',
                answer: '',
                error: 'Could not ask: network timeout',
                toolMessages: sanitized,
            },
            { role: 'user', text: 'Empty failed turn' },
            { role: 'ai', status: 'error', answer: '', error: '429', toolMessages: [] },
        ]);

        expect(history).toHaveLength(4);
        expect(history[0]).toEqual({ role: 'user', content: 'Inspect and fix the bug' });
        expect(history[1].role).toBe('assistant');
        expect(history[1].tool_calls[0].id).toBe('c1');
        expect(history[2]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' });
        expect(history[3].role).toBe('assistant');
        expect(history[3].content).toContain('network timeout');
    });

    test('runAsk invokes onCheckpoint after each completed tool turn, preserves persisted captures on failure, and attaches toolMessages to error', async () => {
        const deletedPaths = [];
        const capturePath = '/user/images/_ai_attachments/cap_saved_mid.jpg';
        const checkpoints = [];

        const fetchFn = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/checkpoint') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, status: 'in_progress', changes: [] }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            if (url === '/api/ai/page/action') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        attachment: { path: capturePath, mimeType: 'image/jpeg', name: 'cap.jpg' },
                    }),
                };
            }
            if (url === '/api/images/delete-batch') {
                deletedPaths.push(...(body.paths || []));
                return { ok: true, status: 200, json: async () => ({ deleted: body.paths || [], missing: [], failed: [] }) };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });

        let round = 0;
        const request = jest.fn(async () => {
            round += 1;
            if (round === 1) {
                return { text: '', calls: [{ id: 'cap_1', name: 'wb_app_capture', args: {} }] };
            }
            throw new Error('Upstream disconnected mid-turn');
        });

        let caught = null;
        try {
            await runAsk({
                question: 'Check layout',
                sessionId: 'sess_mid',
                turnId: 'turn_mid',
                fetchFn,
                loadDataUrl: async () => 'data:image/jpeg;base64,AA==',
                request,
                onCheckpoint: async (cp) => {
                    checkpoints.push(cp);
                },
            });
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeTruthy();
        expect(checkpoints).toHaveLength(1);
        expect(checkpoints[0].event).toBe('tool_turn');
        expect(checkpoints[0].toolMessages).toHaveLength(2);
        expect(caught.toolMessages).toHaveLength(2);
        expect(caught.captureAttachmentPaths).toEqual([capturePath]);
        // Persisted capture path must NOT be deleted on subsequent round error
        expect(deletedPaths).toEqual([]);
    });

    test('ask session controller forkSession() locks concurrent forks/sends and discards stale results on navigation', async () => {
        function deferred() {
            let resolve;
            const promise = new Promise((r) => { resolve = r; });
            return { promise, resolve };
        }

        const activeScope = { scope: 'global' };
        const byId = new Map();
        const original = {
            id: 'sess_orig',
            kind: 'ask',
            title: 'Original',
            updatedAt: 100,
            turns: [
                { role: 'user', text: 'First Q', at: 1 },
                { role: 'ai', answer: 'First A', at: 2 },
            ],
        };
        const other = {
            id: 'sess_other',
            kind: 'ask',
            title: 'Other',
            updatedAt: 90,
            turns: [{ role: 'user', text: 'Other Q', at: 1 }],
        };
        byId.set(original.id, structuredClone(original));
        byId.set(other.id, structuredClone(other));

        let seq = 0;
        let createGate = null;
        let createStarted = null;
        const store = {
            get: jest.fn(async (id) => (byId.has(id) ? structuredClone(byId.get(id)) : null)),
            create: jest.fn(async (fields) => {
                if (createStarted) createStarted.resolve();
                if (createGate) await createGate.promise;
                seq += 1;
                const created = { id: `sess_fork_${seq}`, updatedAt: 200 + seq, turns: [], ...structuredClone(fields) };
                byId.set(created.id, structuredClone(created));
                return structuredClone(created);
            }),
            update: jest.fn(async (id, patch) => {
                const cur = byId.get(id);
                if (!cur) return null;
                const next = { ...cur, ...structuredClone(patch), updatedAt: Date.now() };
                byId.set(id, structuredClone(next));
                return structuredClone(next);
            }),
        };

        const ctrl = createAskSessionController({
            store,
            currentScope: () => activeScope,
            activeContextKey: () => 'global',
            isScopeInCurrentContext: () => true,
        });
        await ctrl.selectHistorySession(original.id);

        // 1) Concurrent forkSession() and beginSend() are rejected while forkSession() is awaiting store.create()
        createStarted = deferred();
        createGate = deferred();
        const firstFork = ctrl.forkSession({ upto: 0, title: 'Original (branch)' });
        await createStarted.promise;
        expect(ctrl.isBusy()).toBe(true);

        const secondFork = await ctrl.forkSession({ upto: 0, title: 'Duplicate' });
        const concurrentSend = await ctrl.beginSend({ question: 'Race Q', hasAnyContent: true });
        expect(secondFork.ok).toBe(false);
        expect(concurrentSend).toEqual({ ok: false, persisted: false });
        expect(store.create).toHaveBeenCalledTimes(1);

        createGate.resolve();
        const firstRes = await firstFork;
        expect(firstRes.ok).toBe(true);
        expect(firstRes.created.id).toBe('sess_fork_1');
        expect(ctrl.getSession()?.id).toBe('sess_fork_1');
        expect(ctrl.isBusy()).toBe(false);

        // 2) Navigating away during prepareTurns rolls back and skips store.create()
        await ctrl.selectHistorySession(original.id);
        const prepGate = deferred();
        const prepStarted = deferred();
        const onRollback = jest.fn();
        createGate = null;
        createStarted = null;
        const stalePrepFork = ctrl.forkSession({
            upto: 0,
            title: 'Stale prep branch',
            onRollback,
            prepareTurns: async () => {
                prepStarted.resolve();
                await prepGate.promise;
                return [];
            },
        });
        await prepStarted.promise;
        await ctrl.selectHistorySession(other.id);
        prepGate.resolve();

        const stalePrepRes = await stalePrepFork;
        expect(stalePrepRes.ok).toBe(false);
        expect(stalePrepRes.stale).toBe(true);
        expect(onRollback).toHaveBeenCalledTimes(1);
        expect(store.create).toHaveBeenCalledTimes(1);
        expect(ctrl.getSession()?.id).toBe(other.id);

        // 3) Navigating away during store.create() does not hijack active selection
        await ctrl.selectHistorySession(original.id);
        createStarted = deferred();
        createGate = deferred();
        const staleCreateFork = ctrl.forkSession({ upto: 0, title: 'Stale create branch' });
        await createStarted.promise;
        await ctrl.selectHistorySession(other.id);
        createGate.resolve();

        const staleCreateRes = await staleCreateFork;
        expect(staleCreateRes.ok).toBe(false);
        expect(staleCreateRes.stale).toBe(true);
        expect(ctrl.getSession()?.id).toBe(other.id);
    });

    test('runAsk emits onAssistantText for intermediate tool rounds and preserves partialAnswer if aborted mid-tool', async () => {
        const ac = new AbortController();
        const emittedTexts = [];
        const checkpoints = [];
        let toolCallNum = 0;

        const fetchFn = makeAiFetchMock({
            onRead: async (body) => {
                toolCallNum += 1;
                if (toolCallNum === 2) {
                    ac.abort();
                }
                return { path: body.path, content: 'content-ok', truncated: false };
            },
        });

        let round = 0;
        let caught = null;
        try {
            await runAsk({
                question: 'Diagnose and fix',
                sessionId: 'sess_iter_txt',
                turnId: 'turn_iter_txt',
                signal: ac.signal,
                fetchFn,
                onAssistantText: (evt) => emittedTexts.push(evt.text),
                onCheckpoint: async (cp) => checkpoints.push(cp),
                request: async () => {
                    round += 1;
                    if (round === 1) {
                        return {
                            text: 'Round 1 analysis before reading.',
                            calls: [{ id: 'c1', name: 'wb_read', args: { path: '/a.json' } }],
                        };
                    }
                    return {
                        text: 'Round 2 plan before second read.',
                        calls: [{ id: 'c2', name: 'wb_read', args: { path: '/b.json' } }],
                    };
                },
            });
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeTruthy();
        expect(emittedTexts).toEqual([
            'Round 1 analysis before reading.',
            'Round 2 plan before second read.',
        ]);
        expect(checkpoints.map(cp => cp.event)).toEqual(['assistant_text', 'tool_turn', 'assistant_text']);
        expect(checkpoints[0].partialAnswer).toBe('Round 1 analysis before reading.');
        expect(checkpoints[1].partialAnswer).toBeUndefined();
        expect(checkpoints[2].partialAnswer).toBe('Round 2 plan before second read.');
        expect(caught.partialAnswer).toBe('Round 2 plan before second read.');

        const rounds = extractAskProcessRounds({
            toolMessages: caught.toolMessages,
            partialAnswer: caught.partialAnswer,
        });
        expect(rounds).toHaveLength(2);
        expect(rounds[0].text).toBe('Round 1 analysis before reading.');
        expect(rounds[0].tools).toHaveLength(1);
        expect(rounds[0].tools[0].name).toBe('wb_read');
        expect(rounds[1].text).toBe('Round 2 plan before second read.');
        expect(rounds[1].interrupted).toBe(true);

        const copied = formatAskTurnCopyText({
            toolMessages: caught.toolMessages,
            partialAnswer: caught.partialAnswer,
            error: 'Stopped.',
        });
        expect(copied).toContain('Round 1 analysis before reading.');
        expect(copied).toContain('Round 2 plan before second read.');

        const replayed = buildAskHistory([
            { role: 'user', text: 'Diagnose and fix' },
            {
                role: 'ai',
                status: 'stopped',
                answer: '',
                error: 'Stopped.',
                toolMessages: caught.toolMessages,
                partialAnswer: caught.partialAnswer,
            },
        ]);
        expect(replayed[replayed.length - 1].role).toBe('assistant');
        expect(replayed[replayed.length - 1].content).toContain('Round 2 plan before second read.');
    });

    test('hasAskTurnCopyText and read-only buildAskHistory avoid cloning toolMessages', () => {
        const rawToolMsg = { role: 'tool', tool_call_id: 'c1', content: 'huge-tool-output' };
        const rawAsstMsg = {
            role: 'assistant',
            content: 'Intermediate note',
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'wb_read', arguments: '{}' } }],
        };
        const turnWithRoundTextOnly = {
            role: 'ai',
            answer: '',
            toolMessages: [rawAsstMsg, rawToolMsg],
        };
        const emptyToolOnlyTurn = {
            role: 'ai',
            answer: '',
            toolMessages: [
                {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{ id: 'c2', type: 'function', function: { name: 'wb_read', arguments: '{}' } }],
                },
                { role: 'tool', tool_call_id: 'c2', content: 'data' },
            ],
        };

        expect(hasAskTurnCopyText(null)).toBe(false);
        expect(hasAskTurnCopyText(emptyToolOnlyTurn)).toBe(false);
        expect(hasAskTurnCopyText(turnWithRoundTextOnly)).toBe(true);
        expect(hasAskTurnCopyText({ role: 'ai', answer: '', error: 'Failed' })).toBe(true);
        expect(hasAskTurnCopyText({ role: 'ai', answer: '', partialAnswer: 'Draft' })).toBe(true);

        const turns = [
            { role: 'user', text: 'Check env' },
            { ...turnWithRoundTextOnly, answer: 'Done' },
        ];
        const readOnlyHist = buildAskHistory(turns, { cloneMessages: false });
        expect(readOnlyHist[1]).toBe(rawAsstMsg);
        expect(readOnlyHist[2]).toBe(rawToolMsg);

        const clonedHist = buildAskHistory(turns);
        expect(clonedHist[1]).not.toBe(rawAsstMsg);
        expect(clonedHist[2]).not.toBe(rawToolMsg);
    });
});
