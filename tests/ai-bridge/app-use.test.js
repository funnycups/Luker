// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest } from '@jest/globals';

import {
    simulatePromptDryRun,
    handleRegexTest,
    handleReadFrontendLogs,
    handleReadWorldInfoTrace,
    handleReadLastBudget,
    handleReadPluginRegex,
} from '../../public/scripts/ai-bridge/app-use/simulate.js';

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
