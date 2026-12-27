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
    sanitizeReplayableToolMessages,
    UNIFIED_ASK_TOOL_NAMES,
} from '../../public/scripts/extensions/workbench/model/ask.js';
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

    test('ask page guards concurrent session deletion in send() and increments selectionVersion on scope change even when session is null', async () => {
        const { JSDOM } = await import('jsdom');
        const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
        const prevWindow = globalThis.window;
        const prevDocument = globalThis.document;
        const prevElement = globalThis.Element;
        const prevHTMLElement = globalThis.HTMLElement;
        const prevHTMLSelectElement = globalThis.HTMLSelectElement;
        const prevNode = globalThis.Node;
        const prevMutationObserver = globalThis.MutationObserver;
        const prevAbortController = globalThis.AbortController;
        const prevEvent = globalThis.Event;
        const prevRAF = globalThis.requestAnimationFrame;
        const prevLuker = globalThis.Luker;
        globalThis.window = dom.window;
        globalThis.document = dom.window.document;
        globalThis.Element = dom.window.Element;
        globalThis.HTMLElement = dom.window.HTMLElement;
        globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
        globalThis.Node = dom.window.Node;
        globalThis.MutationObserver = dom.window.MutationObserver;
        globalThis.AbortController = dom.window.AbortController;
        globalThis.Event = dom.window.Event;
        globalThis.requestAnimationFrame = (cb) => cb();
        globalThis.fetch = makeAiFetchMock();
        delete globalThis.Luker;
        try {
            const { createAskPage } = await import('../../public/scripts/extensions/workbench/pages/ask.js');

            // 1) Scope change while session === null and store.create is pending:
            //    syncScopeChange must increment selectionVersion so Chat B isn't stuck busy or hijacked.
            let activeChat = { chatId: 'chatA.jsonl', label: 'Chat A', floors: 1, target: { is_group: false, avatar_url: 'a.png', file_name: 'chatA.jsonl' } };
            let resolveCreate;
            const createdInA = { id: 'sess_A', kind: 'ask', title: 'From A', turns: [], updatedAt: Date.now() };
            const byId = new Map();
            const aiRequestSpy = jest.fn(async () => ({ text: 'Reply A', calls: [] }));
            const app = {
                sessions: {
                    list: jest.fn(async () => []),
                    get: jest.fn(async (id) => byId.get(id) ?? null),
                    create: jest.fn(async (fields) => {
                        await new Promise((r) => { resolveCreate = r; });
                        const s = { ...createdInA, ...fields };
                        byId.set(s.id, s);
                        return s;
                    }),
                    update: jest.fn(async (id, patch) => {
                        const cur = byId.get(id);
                        if (!cur) return null;
                        const next = { ...cur, ...patch };
                        byId.set(id, next);
                        return next;
                    }),
                },
                source: {
                    listRequests: async () => [],
                    frontendLogCount: () => 0,
                    debugLoggingOn: () => true,
                    aiRequest: aiRequestSpy,
                },
                snapshot: () => ({ chat: activeChat, card: { name: 'A', books: [] }, preset: { name: 'P' }, connection: 'C' }),
                settings: () => ({ ask: {} }),
                suggestions: () => [],
                askProviders: () => [],
                go: jest.fn(),
                toast: jest.fn(),
                saveSettings: jest.fn(),
            };

            const page = createAskPage(app);
            dom.window.document.body.appendChild(page.el);
            await page.show();

            const input = page.el.querySelector('textarea.wb-input');
            const sendBtn = page.el.querySelector('button.wb-send');
            input.value = 'Question in Chat A';
            sendBtn.click();
            await Promise.resolve();
            expect(sendBtn.disabled).toBe(true);

            // Switch to Chat B while session === null and store.create is still pending
            activeChat = { chatId: 'chatB.jsonl', label: 'Chat B', floors: 1, target: { is_group: false, avatar_url: 'b.png', file_name: 'chatB.jsonl' } };
            page.onSnapshot();
            await new Promise(r => setTimeout(r, 10));
            expect(sendBtn.disabled).toBe(false);

            // Chat A's send finishes; it must NOT hijack Chat B's empty view
            resolveCreate();
            await new Promise(r => setTimeout(r, 20));
            expect(page.el.textContent).not.toContain('Reply A');
            page.destroy();

            // 2) Concurrent deletion before store.update(userTurn) returns null -> exits cleanly without calling aiRequest or toasting TypeError
            const aiSpy2 = jest.fn(async () => ({ text: 'Should not run', calls: [] }));
            const toastSpy2 = jest.fn();
            const existing = { id: 'del_sess', kind: 'ask', title: 'Soon deleted', turns: [], updatedAt: Date.now() };
            const app2 = {
                ...app,
                sessions: {
                    list: jest.fn(async () => [existing]),
                    get: jest.fn(async () => existing),
                    create: jest.fn(async () => existing),
                    update: jest.fn(async () => null),
                },
                source: {
                    ...app.source,
                    aiRequest: aiSpy2,
                },
                toast: toastSpy2,
            };
            const page2 = createAskPage(app2);
            dom.window.document.body.appendChild(page2.el);
            await page2.show();
            const hist = page2.el.querySelector('select.wb-chat-hist');
            hist.value = 'del_sess';
            hist.dispatchEvent(new dom.window.Event('change'));
            await new Promise(r => setTimeout(r, 10));

            const input2 = page2.el.querySelector('textarea.wb-input');
            const sendBtn2 = page2.el.querySelector('button.wb-send');
            input2.value = 'After delete';
            sendBtn2.click();
            await new Promise(r => setTimeout(r, 20));
            expect(aiSpy2).not.toHaveBeenCalled();
            expect(toastSpy2).not.toHaveBeenCalled();
            expect(input2.value).toBe('After delete');
            page2.destroy();
        } finally {
            globalThis.window = prevWindow;
            globalThis.document = prevDocument;
            globalThis.Element = prevElement;
            globalThis.HTMLElement = prevHTMLElement;
            globalThis.HTMLSelectElement = prevHTMLSelectElement;
            globalThis.Node = prevNode;
            globalThis.MutationObserver = prevMutationObserver;
            globalThis.AbortController = prevAbortController;
            globalThis.Event = prevEvent;
            globalThis.requestAnimationFrame = prevRAF;
            if (prevLuker === undefined) delete globalThis.Luker;
            else globalThis.Luker = prevLuker;
        }
    });

    test('ask page locks existing session pre-run via pendingSessions and bails regenerate() when store.update returns null', async () => {
        const { JSDOM } = await import('jsdom');
        const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
        const prevWindow = globalThis.window;
        const prevDocument = globalThis.document;
        const prevElement = globalThis.Element;
        const prevHTMLElement = globalThis.HTMLElement;
        const prevHTMLSelectElement = globalThis.HTMLSelectElement;
        const prevNode = globalThis.Node;
        const prevMutationObserver = globalThis.MutationObserver;
        const prevAbortController = globalThis.AbortController;
        const prevEvent = globalThis.Event;
        const prevRAF = globalThis.requestAnimationFrame;
        const prevLuker = globalThis.Luker;
        globalThis.window = dom.window;
        globalThis.document = dom.window.document;
        globalThis.Element = dom.window.Element;
        globalThis.HTMLElement = dom.window.HTMLElement;
        globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
        globalThis.Node = dom.window.Node;
        globalThis.MutationObserver = dom.window.MutationObserver;
        globalThis.AbortController = dom.window.AbortController;
        globalThis.Event = dom.window.Event;
        globalThis.requestAnimationFrame = (cb) => cb();
        globalThis.fetch = makeAiFetchMock();
        delete globalThis.Luker;
        try {
            const { createAskPage } = await import('../../public/scripts/extensions/workbench/pages/ask.js');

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
            byId.set(existing.id, JSON.parse(JSON.stringify(existing)));

            let resolveGet;
            let holdNextGet = false;
            const aiRequestSpy = jest.fn(async () => ({ text: 'Second A', calls: [] }));
            const updateSpy = jest.fn(async (id, patch) => {
                const cur = byId.get(id);
                if (!cur) return null;
                const next = { ...cur, ...JSON.parse(JSON.stringify(patch)), updatedAt: Date.now() };
                byId.set(id, next);
                return JSON.parse(JSON.stringify(next));
            });

            const app = {
                sessions: {
                    list: jest.fn(async () => [...byId.values()].map(s => JSON.parse(JSON.stringify(s)))),
                    get: jest.fn(async (id) => {
                        if (holdNextGet) {
                            holdNextGet = false;
                            await new Promise((resolve) => { resolveGet = resolve; });
                        }
                        return byId.has(id) ? JSON.parse(JSON.stringify(byId.get(id))) : null;
                    }),
                    create: jest.fn(async (fields) => ({ id: 'unexpected', turns: [], ...fields })),
                    update: updateSpy,
                },
                source: {
                    listRequests: async () => [],
                    frontendLogCount: () => 0,
                    debugLoggingOn: () => true,
                    aiRequest: aiRequestSpy,
                },
                snapshot: () => ({ chat: { label: 'Chat 1', floors: 2 }, card: { name: 'Alice', books: [] }, preset: { name: 'Default' }, connection: 'Main' }),
                settings: () => ({ ask: {} }),
                suggestions: () => [],
                askProviders: () => [],
                go: jest.fn(),
                toast: jest.fn(),
                saveSettings: jest.fn(),
            };

            const page = createAskPage(app);
            dom.window.document.body.appendChild(page.el);
            await page.show();

            const hist = page.el.querySelector('select.wb-chat-hist');
            hist.value = existing.id;
            hist.dispatchEvent(new dom.window.Event('change'));
            await new Promise(r => setTimeout(r, 10));

            const input = page.el.querySelector('textarea.wb-input');
            const sendBtn = page.el.querySelector('button.wb-send');
            holdNextGet = true;
            input.value = 'Second Q';
            sendBtn.click();

            // Existing session must lock immediately while pre-run store.get() is pending
            expect(sendBtn.disabled).toBe(true);
            expect(input.disabled).toBe(true);

            // Second click + Enter keydown must NOT trigger a second concurrent send()
            sendBtn.click();
            input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            await Promise.resolve();
            expect(aiRequestSpy).not.toHaveBeenCalled();

            resolveGet();
            await new Promise(r => setTimeout(r, 20));
            expect(aiRequestSpy).toHaveBeenCalledTimes(1);
            expect(sendBtn.disabled).toBe(false);
            expect(input.disabled).toBe(false);
            expect(byId.get(existing.id).turns).toHaveLength(4);

            // regenerate() must bail cleanly without overwriting input.value or calling send() when store.update returns null
            updateSpy.mockResolvedValueOnce(null);
            aiRequestSpy.mockClear();
            input.value = 'Unsent draft';
            const regenBtn = [...page.el.querySelectorAll('.wb-msg-act')].find(b => b.textContent.includes('Answer again'));
            expect(regenBtn).toBeTruthy();
            regenBtn.click();
            await new Promise(r => setTimeout(r, 20));
            expect(aiRequestSpy).not.toHaveBeenCalled();
            expect(input.value).toBe('Unsent draft');

            page.destroy();
        } finally {
            globalThis.window = prevWindow;
            globalThis.document = prevDocument;
            globalThis.Element = prevElement;
            globalThis.HTMLElement = prevHTMLElement;
            globalThis.HTMLSelectElement = prevHTMLSelectElement;
            globalThis.Node = prevNode;
            globalThis.MutationObserver = prevMutationObserver;
            globalThis.AbortController = prevAbortController;
            globalThis.Event = prevEvent;
            globalThis.requestAnimationFrame = prevRAF;
            if (prevLuker === undefined) delete globalThis.Luker;
            else globalThis.Luker = prevLuker;
        }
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
});
