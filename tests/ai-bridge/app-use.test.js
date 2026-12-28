/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest, beforeEach } from '@jest/globals';

import {
    describeElement,
    getElementByRef,
    invalidateSnapshotRefs,
    isElementHiddenByStyle,
    takeAppSnapshot,
} from '../../public/scripts/ai-bridge/app-use/snapshot.js';
import { interactWithApp } from '../../public/scripts/ai-bridge/app-use/interact.js';
import { evaluateInApp } from '../../public/scripts/ai-bridge/app-use/evaluate.js';
import {
    simulatePromptDryRun,
    handleRegexTest,
    handleReadFrontendLogs,
    handleReadWorldInfoTrace,
    handleReadLastBudget,
    handleReadPluginRegex,
} from '../../public/scripts/ai-bridge/app-use/simulate.js';

describe('ai-bridge app-use: snapshot protocol, refs, pagination & password masking', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        invalidateSnapshotRefs();
    });

    test('produces stable s<N>:e<M> refs, paginates via cursor, rejects invalid/expired cursors, and skips display:none ancestors', () => {
        const openDialogs = Array.from({ length: 12 }, (_, i) => `<dialog id="dlg_${i}" open>Dialog ${i}</dialog>`).join('');
        document.body.innerHTML = `
            ${openDialogs}
            <dialog id="closed_dlg">Closed Dialog</dialog>
            <div id="closed_drawer" style="display: none;">
                <dialog id="hidden_dialog" open>Hidden Dialog</dialog>
            </div>
        `;

        const page1 = takeAppSnapshot({ pageSize: 5 });
        expect(page1.ok).toBe(true);
        expect(page1.totalNodes).toBe(12);
        expect(page1.nodes).toHaveLength(5);
        expect(page1.nextCursor).toBe(`s${page1.snapshotId}:5`);

        // Stable ref format s<N>:e<M> resolves back to the exact live DOM element
        const firstNode = page1.nodes[0];
        expect(firstNode.ref).toMatch(new RegExp(`^s${page1.snapshotId}:e\\d+$`));
        expect(getElementByRef(firstNode.ref)).toBe(document.getElementById(firstNode.id));

        const page2 = takeAppSnapshot({ cursor: page1.nextCursor, pageSize: 5 });
        expect(page2.ok).toBe(true);
        expect(page2.nodes).toHaveLength(5);
        const refs1 = new Set(page1.nodes.map((n) => n.ref));
        expect(page2.nodes.some((n) => refs1.has(n.ref))).toBe(false);

        // Hidden / closed dialogs are excluded from snapshot
        const fullSnap = takeAppSnapshot({ pageSize: 50 });
        expect(fullSnap.nodes.some((n) => n.id === 'closed_dlg')).toBe(false);
        expect(fullSnap.nodes.some((n) => n.id === 'hidden_dialog')).toBe(false);
        expect(isElementHiddenByStyle(document.getElementById('closed_dlg'))).toBe(true);
        expect(isElementHiddenByStyle(document.getElementById('hidden_dialog'))).toBe(true);
        expect(isElementHiddenByStyle(document.getElementById('dlg_0'))).toBe(false);

        // Invalid cursor & missing root error contracts
        expect(takeAppSnapshot({ cursor: 'malformed' })).toMatchObject({ ok: false, code: 'invalid_cursor' });
        expect(takeAppSnapshot({ root: '#does_not_exist' })).toMatchObject({ ok: false, code: 'root_not_found' });

        // invalidateSnapshotRefs clears both element refs and pagination cursors
        invalidateSnapshotRefs();
        expect(getElementByRef(firstNode.ref)).toBeNull();
        expect(takeAppSnapshot({ cursor: page1.nextCursor })).toMatchObject({ ok: false, code: 'expired_cursor' });
    });

    test('describeElement masks only password inputs, applies zero heuristic redaction, and flags interact-ignored regions', () => {
        document.body.innerHTML = `
            <main id="app">
                <input id="api_key_text" type="text" value="Bearer sk-live-secret-12345 https://example.com/hook?token=abc" />
                <input id="secret_pw" type="password" value="hunter2" />
                <p id="note">Endpoint https://api.internal.local/v1?key=RAW_TOKEN_999</p>
            </main>
            <div id="wb_chat" data-luker-ai-ignore-interact="true">
                <button id="self_btn">Workbench Self Button</button>
            </div>
        `;

        const pwNode = describeElement(document.getElementById('secret_pw'), 's1:e1', 1);
        expect(pwNode.masked).toBe(true);
        expect(pwNode.value).not.toContain('hunter2');

        const textNode = describeElement(document.getElementById('api_key_text'), 's1:e2', 1);
        expect(textNode.masked).toBeUndefined();
        expect(textNode.value).toBe('Bearer sk-live-secret-12345 https://example.com/hook?token=abc');

        const noteNode = describeElement(document.getElementById('note'), 's1:e3', 1);
        expect(noteNode.name).toContain('https://api.internal.local/v1?key=RAW_TOKEN_999');

        const ignoredNode = describeElement(document.getElementById('self_btn'), 's1:e4', 1);
        expect(ignoredNode.states).toContain('interact-ignored');
    });
});

describe('ai-bridge app-use: interact protocol & protection guards', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        invalidateSnapshotRefs();
    });

    test('enforces action/arg validation, display:none rejection, and data-luker-ai-ignore-interact guard', async () => {
        document.body.innerHTML = `
            <div id="closed_drawer" style="display: none;">
                <dialog id="hidden_dlg" open>Hidden</dialog>
            </div>
            <div id="wb_chat" data-luker-ai-ignore-interact="true">
                <dialog id="self_dlg" open>Workbench Self Surface</dialog>
            </div>
        `;

        expect(await interactWithApp({ action: 'drag', selector: '#self_dlg' })).toMatchObject({
            ok: false,
            code: 'invalid_action',
        });
        expect(await interactWithApp({ action: 'click' })).toMatchObject({
            ok: false,
            code: 'invalid_args',
        });
        expect(await interactWithApp({ action: 'click', ref: 's99:e99' })).toMatchObject({
            ok: false,
            code: 'ref_not_found',
        });
        expect(await interactWithApp({ action: 'click', selector: '#missing_control' })).toMatchObject({
            ok: false,
            code: 'element_not_found',
        });

        let hiddenClicked = 0;
        document.getElementById('hidden_dlg').addEventListener('click', () => { hiddenClicked++; });
        const hiddenRes = await interactWithApp({ action: 'click', selector: '#hidden_dlg' });
        expect(hiddenRes).toMatchObject({ ok: false, code: 'not_visible' });
        expect(hiddenClicked).toBe(0);

        const snap = takeAppSnapshot({ pageSize: 50 });
        const selfRef = snap.nodes.find((n) => n.id === 'self_dlg')?.ref;
        expect(selfRef).toBeTruthy();

        let selfClicked = 0;
        document.getElementById('self_dlg').addEventListener('click', () => { selfClicked++; });

        // Guard prevents BOTH ref-based and selector-based clicks inside data-luker-ai-ignore-interact="true"
        const refBlockedRes = await interactWithApp({ action: 'click', ref: selfRef });
        expect(refBlockedRes).toMatchObject({ ok: false, code: 'interact_ignored' });
        expect(selfClicked).toBe(0);

        const selBlockedRes = await interactWithApp({ action: 'click', selector: '#self_dlg' });
        expect(selBlockedRes).toMatchObject({ ok: false, code: 'interact_ignored' });
        expect(selfClicked).toBe(0);

        // Only explicit allowIgnored: true may bypass the protected region guard
        const explicitAllowRes = await interactWithApp({ action: 'click', selector: '#self_dlg', allowIgnored: true });
        expect(explicitAllowRes.ok).toBe(true);
        expect(selfClicked).toBe(1);
    });
});

describe('ai-bridge app-use: evaluate', () => {
    beforeEach(() => {
        document.body.innerHTML = '<dialog id="e_dlg" open>Go</dialog>';
        invalidateSnapshotRefs();
    });

    test('runs AsyncFunction in page scope, invalidates prior snapshot refs, and rejects non-JSON results explicitly', async () => {
        const snap = takeAppSnapshot();
        const dlgRef = snap.nodes.find((n) => n.id === 'e_dlg').ref;
        expect(getElementByRef(dlgRef)).toBe(document.getElementById('e_dlg'));

        const res = await evaluateInApp({
            code: 'const label = await Promise.resolve(document.getElementById("e_dlg").textContent); return { label, sum: 2 + 3 };',
        });
        expect(res.ok).toBe(true);
        expect(res.result).toEqual({ label: 'Go', sum: 5 });
        // Prior snapshot refs are invalidated after evaluate mutates/runs arbitrary page code
        expect(getElementByRef(dlgRef)).toBeNull();

        const circularRes = await evaluateInApp({
            code: 'const a = {}; a.self = a; return a;',
        });
        expect(circularRes.ok).toBe(false);
        expect(circularRes.code).toBe('non_serializable');
        expect(circularRes.error).toMatch(/JSON/i);

        expect(await evaluateInApp({ code: 'return () => {};' })).toMatchObject({ ok: false, code: 'non_serializable' });
        expect(await evaluateInApp({ code: '   ' })).toMatchObject({ ok: false, code: 'invalid_args' });
        expect(await evaluateInApp({ code: 'const x = ;' })).toMatchObject({ ok: false, code: 'syntax_error' });

        const ac = new AbortController();
        ac.abort();
        expect(await evaluateInApp({ code: 'return 1;' }, { signal: ac.signal })).toMatchObject({ ok: false, code: 'aborted' });
    });
});

describe('ai-bridge app-use: prompt_simulate', () => {
    test('rejects when generation is in flight or when no chat is open, and returns messages/breakdown/trace otherwise', async () => {
        const busy = await simulatePromptDryRun(
            { user_message: 'Hello' },
            { isGenerationInFlight: () => true, getContext: () => ({ chat: [{}], characterId: 0 }) },
        );
        expect(busy).toMatchObject({ ok: false, code: 'generation_in_flight' });

        const noChat = await simulatePromptDryRun(
            { user_message: 'Hello' },
            { isGenerationInFlight: () => false, getContext: () => ({ chat: [], characterId: undefined, groupId: null }) },
        );
        expect(noChat).toMatchObject({ ok: false, code: 'no_active_chat' });

        // Path A: real ctx.generate('normal', {}, true) dry-run hook lifecycle
        const listeners = new Map();
        const eventSource = {
            on(ev, fn) {
                if (!listeners.has(ev)) listeners.set(ev, new Set());
                listeners.get(ev).add(fn);
            },
            makeFirst(ev, fn) {
                const existing = [...(listeners.get(ev) || [])];
                listeners.set(ev, new Set([fn, ...existing]));
            },
            off(ev, fn) {
                listeners.get(ev)?.delete(fn);
            },
            async emit(ev, ...args) {
                for (const fn of [...(listeners.get(ev) || [])]) {
                    await fn(...args);
                }
            },
        };
        const liveChat = [{ name: 'Alice', is_user: false, mes: 'Hi there.' }];
        const dryRunGenerate = jest.fn(async (type, _opts, dryRun) => {
            expect(type).toBe('normal');
            expect(dryRun).toBe(true);
            const ctxPayload = { dryRun: true, coreChat: liveChat.slice(), maxContext: 8192 };
            await eventSource.emit('generation_context_ready', ctxPayload);
            const assembled = [
                { role: 'system', content: 'System prompt' },
                ...ctxPayload.coreChat.map((m) => ({ role: m.is_user ? 'user' : 'assistant', content: m.mes })),
            ];
            await eventSource.emit('chat_completion_prompt_ready', { chat: assembled, dryRun: true });
            await eventSource.emit('generate_after_data', { prompt: assembled }, true);
        });

        const dryRunRes = await simulatePromptDryRun(
            { user_message: 'Test prompt via generate' },
            {
                isGenerationInFlight: () => false,
                getContext: () => ({
                    characterId: 0,
                    characters: [{ name: 'Alice', avatar: 'Alice.png' }],
                    chat: liveChat,
                    name1: 'User',
                    name2: 'Alice',
                    maxContext: 8192,
                    generate: dryRunGenerate,
                    eventSource,
                    eventTypes: {
                        GENERATION_CONTEXT_READY: 'generation_context_ready',
                        CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
                        GENERATE_AFTER_DATA: 'generate_after_data',
                    },
                    promptManager: { tokenHandler: { counts: { main: 12, chatHistory: 20, worldInfoBefore: 8 } } },
                    chatWorldInfo: {
                        getActivationTrace: async () => ({
                            scopeKey: 'chat-1',
                            entries: [{ world: 'Lore', uid: 1, recentDryRunScans: [{ activated: true }] }],
                        }),
                    },
                }),
            },
        );

        expect(dryRunGenerate).toHaveBeenCalledTimes(1);
        // Live ctx.chat must never be mutated by dry-run user_message
        expect(liveChat).toHaveLength(1);
        // All temporary listeners must be detached after completion
        expect(listeners.get('generation_context_ready')?.size || 0).toBe(0);
        expect(listeners.get('chat_completion_prompt_ready')?.size || 0).toBe(0);
        expect(listeners.get('generate_after_data')?.size || 0).toBe(0);
        expect(dryRunRes.ok).toBe(true);
        expect(dryRunRes.messages).toEqual([
            { role: 'system', content: 'System prompt' },
            { role: 'assistant', content: 'Hi there.' },
            { role: 'user', content: 'Test prompt via generate' },
        ]);
        expect(dryRunRes.breakdown).toMatchObject({ main: 12, chatHistory: 20, worldInfoBefore: 8 });
        expect(dryRunRes.activation.entries).toHaveLength(1);

        // Path B: direct OpenAI assembly formats raw ST floors via formatOpenAIChatMessages
        // and parses string mesExamples + persona / charDepthPrompt / worldInfoDepth
        let receivedPrepareArgs = null;
        const okRes = await simulatePromptDryRun(
            { user_message: 'Direct user message' },
            {
                isGenerationInFlight: () => false,
                getContext: () => ({
                    characterId: 0,
                    characters: [{ name: 'Alice', avatar: 'Alice.png' }],
                    chat: [{ name: 'Alice', is_user: false, mes: 'Floor zero reply.' }],
                    name1: 'Hero',
                    name2: 'Alice',
                    maxContext: 8192,
                    extensionPrompts: {},
                    getCharacterCardFields: () => ({
                        description: 'Desc',
                        personality: 'Kind',
                        scenario: 'Tavern',
                        persona: 'Hero persona text',
                        charDepthPrompt: 'Depth guidance',
                        mesExamples: '<START>\n{{user}}: Hello\n{{char}}: Welcome!',
                        system: '',
                        jailbreak: '',
                    }),
                    simulateWorldInfoActivation: async () => ({
                        worldInfoBeforeEntries: ['Lore before'],
                        worldInfoAfterEntries: [],
                        worldInfoDepth: [{ depth: 2, role: 0, entries: ['Depth lore entry'] }],
                        worldInfoExamples: [],
                        anBefore: [],
                        anAfter: [],
                    }),
                    chatWorldInfo: {
                        getActivationTrace: async () => ({
                            scopeKey: 'chat-1',
                            entries: [{ world: 'Lore', uid: 1, recentDryRunScans: [{ activated: true }] }],
                        }),
                    },
                }),
                prepareOpenAIMessages: async (args, dryRun) => {
                    expect(dryRun).toBe(true);
                    receivedPrepareArgs = args;
                    const orderedChat = args.messages.slice().reverse().map((m) => ({
                        role: m.role,
                        content: m.content,
                    }));
                    return [
                        [{ role: 'system', content: 'System prompt' }, ...orderedChat],
                        { main: 12, chatHistory: 20, worldInfoBefore: 8 },
                    ];
                },
            },
        );

        expect(okRes.ok).toBe(true);
        expect(receivedPrepareArgs.messages.every((m) => m.role === 'user' || m.role === 'assistant')).toBe(true);
        expect(okRes.messages).toEqual([
            { role: 'system', content: 'System prompt' },
            { role: 'assistant', content: 'Floor zero reply.' },
            { role: 'user', content: 'Direct user message' },
        ]);
        expect(receivedPrepareArgs.messageExamples).toHaveLength(1);
        expect(receivedPrepareArgs.messageExamples[0]).toEqual([
            { role: 'user', name: 'Hero', content: 'Hello' },
            { role: 'assistant', name: 'Alice', content: 'Welcome!' },
        ]);
        expect(receivedPrepareArgs.extensionPrompts.persona?.value).toBe('Hero persona text');
        expect(receivedPrepareArgs.extensionPrompts.char_depth_prompt?.value).toBe('Depth guidance');
        expect(Object.values(receivedPrepareArgs.extensionPrompts).some((e) => e?.value === 'Depth lore entry')).toBe(true);
    });

    test('dispatches regex_test, read_frontend_logs, read_world_info_trace, read_last_budget, and read_plugin_regex', async () => {
        const mockCtx = {
            chat: [{ mes: 'floor zero text' }],
            regex: {
                SCRIPT_TYPES: { GLOBAL: 0, SCOPED: 1, PRESET: 2 },
                getScriptsByType: () => [],
                getScripts: () => [
                    { id: 'rt-1', scriptName: 'Runtime Rule', __runtime_owner: 'memory-graph', findRegex: '/a/g', replaceString: 'b', placement: [2] },
                    { id: 'gl-1', scriptName: 'Global Rule', findRegex: '/c/g', replaceString: 'd', placement: [2] },
                ],
                getPluginLanes: () => ['request'],
                testScript: jest.fn(async ({ script, sampleText }) => ({
                    ok: true,
                    status: 'ok',
                    matched: true,
                    output: `${script.findRegex}:${sampleText}`,
                    preparedFindRegex: script.findRegex,
                    elapsedMs: 0.4,
                    error: null,
                })),
            },
            getFrontendLogsSnapshot: () => ({
                entries: [
                    { timestamp: 1, level: 'log', source: 'app', message: 'boot ok' },
                    { timestamp: 2, level: 'error', source: 'net', message: 'ws error' },
                ],
            }),
            chatWorldInfo: {
                getActivationTrace: async () => ({ scopeKey: 's1', entries: [{ world: 'W', uid: 7 }] }),
            },
            getLastItemizedPromptParams: async () => ({
                this_main_api: 'openai',
                finalPromptTokens: 500,
                thisPrompt_max_context: 8192,
                oaiPromptTokens: 200,
                charDescriptionTokens: 50,
                worldInfoStringTokens: 100,
                ActualChatHistoryTokens: 200,
            }),
        };

        const rx = await handleRegexTest({ find_regex: '/floor/g', replace_string: 'FLR', floor_index: 0 }, { getContext: () => mockCtx });
        expect(rx.ok).toBe(true);
        expect(mockCtx.regex.testScript).toHaveBeenCalledWith(expect.objectContaining({ sampleText: 'floor zero text' }));

        const logs = await handleReadFrontendLogs({ level: 'error' }, { getContext: () => mockCtx });
        expect(logs.ok).toBe(true);
        expect(logs.entries).toHaveLength(1);
        expect(logs.entries[0].message).toBe('ws error');

        const trace = await handleReadWorldInfoTrace({}, { getContext: () => mockCtx });
        expect(trace).toEqual({ ok: true, scopeKey: 's1', entries: [{ world: 'W', uid: 7 }] });

        const budget = await handleReadLastBudget({}, { getContext: () => mockCtx });
        expect(budget.ok).toBe(true);
        expect(budget.available).toBe(true);
        expect(budget.budget.total).toBe(500);
        expect(budget.budget.max).toBe(8192);

        const pluginRx = await handleReadPluginRegex({}, { getContext: () => mockCtx });
        expect(pluginRx.ok).toBe(true);
        expect(pluginRx.scripts).toHaveLength(1);
        expect(pluginRx.scripts[0].owner).toBe('memory-graph');

        // handleRegexTest with scope: 'plugin' resolves runtime plugin scripts by id
        const pluginTest = await handleRegexTest(
            { scope: 'plugin', script_id: 'rt-1', sample_text: 'aaa' },
            { getContext: () => mockCtx },
        );
        expect(pluginTest.ok).toBe(true);
        expect(mockCtx.regex.testScript).toHaveBeenCalledWith(
            expect.objectContaining({
                script: expect.objectContaining({ id: 'rt-1', __runtime_owner: 'memory-graph' }),
                sampleText: 'aaa',
            }),
        );
    });
});
