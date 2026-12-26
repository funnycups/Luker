/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
    computeCompactionThreshold,
    isContextOverflowError,
    compactAgentHistory,
    estimateMessageTokens,
} from '../../public/scripts/extensions/workbench/model/compaction.js';
import { runAsk, buildAskHistory } from '../../public/scripts/extensions/workbench/model/ask.js';
import { createAskPage } from '../../public/scripts/extensions/workbench/pages/ask.js';
import { hydrateMessagesForLlm } from '../../public/scripts/lib/multimodal-messages.js';

async function waitFor(predicate, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Workbench Agent context compaction & upstream overflow recovery', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        document.body.innerHTML = '';
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        jest.restoreAllMocks();
    });

    test('computeCompactionThreshold uses 90% of max(4096, maxContext - maxTokens)', () => {
        expect(computeCompactionThreshold()).toBe(Math.floor(0.9 * (1000000 - 65535)));
        expect(computeCompactionThreshold({ maxContext: 128000, maxTokens: 8000 })).toBe(Math.floor(0.9 * 120000));
        expect(computeCompactionThreshold({ maxContext: 4096, maxTokens: 4000 })).toBe(Math.floor(0.9 * 4096));
    });

    test('isContextOverflowError detects structured codes and cross-provider overflow messages without false positives', () => {
        const overflowCases = [
            Object.assign(new Error('Request failed'), { code: 'context_length_exceeded' }),
            Object.assign(new Error('Bad Request'), { error: { code: 'model_context_window_exceeded' } }),
            Object.assign(new Error('Invalid'), { code: 'prompt_too_long' }),
            new Error('This model\'s maximum context length is 131072 tokens. However, your messages resulted in 140000 tokens.'),
            new Error('prompt is too long: 215000 tokens > 200000 maximum'),
            new Error('The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).'),
            new Error('Input is too long for requested model.'),
            new Error('Your request exceeds the context window of this model. Please reduce the length of the messages.'),
            new Error('Request exceeds the available context size (n_ctx = 32768).'),
        ];
        for (const err of overflowCases) {
            expect(isContextOverflowError(err)).toBe(true);
        }

        const nonOverflowCases = [
            new Error('401 Unauthorized: invalid API key'),
            new Error('429 Too Many Requests: rate limit exceeded'),
            new Error('500 Internal Server Error'),
            new Error('Failed to fetch'),
            null,
            undefined,
        ];
        for (const err of nonOverflowCases) {
            expect(isContextOverflowError(err)).toBe(false);
        }
    });

    test('compactAgentHistory preserves system prompt and latest tail group, and drops oldest raw tool results if summarizer overflows', async () => {
        const messages = [
            { role: 'system', content: 'System rules.' },
            { role: 'user', content: 'First question about lorebook' },
            {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 't1', type: 'function', function: { name: 'wb_bash', arguments: '{"command":"ls"}' } }],
            },
            { role: 'tool', tool_call_id: 't1', content: 'HUGE_RAW_TOOL_OUTPUT_'.repeat(300) },
            { role: 'assistant', content: 'I checked the files.' },
            { role: 'user', content: 'Latest follow-up question to keep intact' },
        ];

        let summaryAttempts = 0;
        const transcriptsSeen = [];
        const generateSummary = jest.fn(async ({ transcript }) => {
            summaryAttempts += 1;
            transcriptsSeen.push(transcript);
            if (summaryAttempts === 1) {
                throw new Error('This model\'s maximum context length is 8192 tokens.');
            }
            return 'Verified lorebook directory; ready for follow-up.';
        });

        const res = await compactAgentHistory({ messages, generateSummary });
        expect(summaryAttempts).toBe(2);
        expect(transcriptsSeen[0]).toContain('HUGE_RAW_TOOL_OUTPUT_');
        expect(transcriptsSeen[1]).not.toContain('HUGE_RAW_TOOL_OUTPUT_'.repeat(50));
        expect(res.summaryText).toContain('Verified lorebook directory');
        expect(res.compactedMessages[0]).toEqual({ role: 'system', content: 'System rules.' });
        expect(res.compactedMessages[1].role).toBe('user');
        expect(res.compactedMessages[1].content).toContain('<context_summary>');
        expect(res.compactedMessages[res.compactedMessages.length - 1]).toEqual({
            role: 'user',
            content: 'Latest follow-up question to keep intact',
        });
        expect(res.afterTokens).toBeLessThan(res.beforeTokens);
    });

    test('runAsk triggers proactive compaction at 90% threshold before calling LLM', async () => {
        const fetchFn = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            return { ok: true, status: 200, json: async () => ({}) };
        });

        const bigHistory = [
            { role: 'user', content: 'Analyze old logs' },
            { role: 'assistant', content: 'LOG_DETAIL '.repeat(2500) },
            { role: 'user', content: 'Second question' },
            { role: 'assistant', content: 'MORE_DETAIL '.repeat(2500) },
        ];

        const generateSummary = jest.fn(async () => 'Compact checkpoint: inspected old logs.');
        const onCompacted = jest.fn();
        const request = jest.fn(async (outbound) => {
            const joined = outbound.map(m => String(m.content || '')).join('\n');
            expect(joined).toContain('<context_summary>');
            expect(joined).toContain('Compact checkpoint: inspected old logs.');
            return { text: 'Answer after proactive compaction.', calls: [] };
        });

        const res = await runAsk({
            question: 'Now check the preset',
            history: bigHistory,
            sessionId: 'sess_proactive',
            turnId: 'turn_proactive',
            maxContext: 8192,
            maxTokens: 2048,
            generateSummary,
            onCompacted,
            request,
            fetchFn,
            context: { getRequestHeaders: () => ({}) },
        });

        expect(generateSummary).toHaveBeenCalledTimes(1);
        expect(onCompacted).toHaveBeenCalledTimes(1);
        expect(res.compactionEvents).toHaveLength(1);
        expect(res.answer).toBe('Answer after proactive compaction.');
    });

    test('runAsk triggers reactive compaction on 128K context_length_exceeded under 1M default preset and retries transparently', async () => {
        const fetchFn = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            return { ok: true, status: 200, json: async () => ({}) };
        });

        const history = [
            { role: 'user', content: 'Older question' },
            { role: 'assistant', content: 'Older verbose answer '.repeat(200) },
        ];

        const generateSummary = jest.fn(async () => 'Summary of older exchange.');
        let attempts = 0;
        const request = jest.fn(async (outbound) => {
            attempts += 1;
            if (attempts === 1) {
                throw new Error('This model\'s maximum context length is 131072 tokens. However, your messages resulted in 140000 tokens.');
            }
            const joined = outbound.map(m => String(m.content || '')).join('\n');
            expect(joined).toContain('<context_summary>');
            expect(joined).toContain('Summary of older exchange.');
            return { text: 'Recovered transparently after overflow.', calls: [] };
        });

        const res = await runAsk({
            question: 'Continue investigation',
            history,
            sessionId: 'sess_reactive',
            turnId: 'turn_reactive',
            // Default 1M preset: proactive threshold will NOT fire, so reactive overflow must catch it!
            maxContext: 1000000,
            maxTokens: 65535,
            generateSummary,
            request,
            fetchFn,
            context: { getRequestHeaders: () => ({}) },
        });

        expect(attempts).toBe(2);
        expect(generateSummary).toHaveBeenCalledTimes(1);
        expect(res.compactionEvents).toHaveLength(1);
        expect(res.answer).toBe('Recovered transparently after overflow.');
    });

    test('hydrateMessagesForLlm strips user and tool image attachments down to text when acceptsImages is false', async () => {
        const loadDataUrl = jest.fn(async () => 'data:image/jpeg;base64,AAAA');
        const messages = [
            { role: 'user', content: 'Look at this', attachments: [{ path: '/user/images/_ai_attachments/u1.png', mime: 'image/png', name: 'u1.png' }] },
            { role: 'assistant', content: '', tool_calls: [{ id: 'cap1', type: 'function', function: { name: 'wb_app_capture', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: 'cap1', content: 'Captured viewport.', attachments: [{ path: '/user/images/_ai_attachments/cap1.jpg', mimeType: 'image/jpeg', name: 'cap1.jpg' }] },
        ];

        const stripped = await hydrateMessagesForLlm(messages, { acceptsImages: false, loadDataUrl });
        expect(loadDataUrl).not.toHaveBeenCalled();
        expect(typeof stripped[0].content).toBe('string');
        expect(stripped[0].content).toContain('Look at this');
        expect(stripped[0].attachments).toBeUndefined();
        expect(typeof stripped[2].content).toBe('string');
        expect(stripped[2].content).toContain('Captured viewport.');
        expect(stripped[2].tool_call_id).toBe('cap1');
        expect(stripped[2].attachments).toBeUndefined();

        const hydrated = await hydrateMessagesForLlm(messages, { acceptsImages: true, loadDataUrl });
        expect(loadDataUrl).toHaveBeenCalledTimes(2);
        expect(Array.isArray(hydrated[2].content)).toBe(true);
        expect(hydrated[2].content.some(p => p.type === 'image_url')).toBe(true);
    });

    test('Ask page displays context-usage ring, supports manual "Compact context now", and renders expandable divider while preserving history', async () => {
        const stored = {
            id: 's_compact',
            kind: 'ask',
            title: 'Long chat',
            updatedAt: Date.now(),
            turns: [
                { role: 'user', text: 'First question', at: 1 },
                { role: 'ai', answer: 'First detailed answer', at: 2 },
                { role: 'user', text: 'Second question', at: 3 },
                { role: 'ai', answer: 'Second detailed answer', at: 4 },
            ],
        };

        const sessions = {
            list: jest.fn(async () => [{ id: stored.id, kind: 'ask', title: stored.title, updatedAt: stored.updatedAt }]),
            get: jest.fn(async () => JSON.parse(JSON.stringify(stored))),
            update: jest.fn(async (_id, patch) => {
                Object.assign(stored, JSON.parse(JSON.stringify(patch)));
                return JSON.parse(JSON.stringify(stored));
            }),
        };

        const app = {
            sessions,
            history: { list: () => [], subscribe: () => () => {} },
            snapshot: () => ({ chat: { label: 'Alice', floors: 4 }, card: { name: 'Alice', books: [] }, preset: { name: 'Default' } }),
            settings: () => ({ ask: {} }),
            suggestions: () => [],
            toast: jest.fn(),
            go: jest.fn(),
            saveSettings: jest.fn(),
            source: {
                getContext: () => ({ getRequestHeaders: () => ({}) }),
                listRequests: async () => [],
                frontendLogCount: async () => 0,
                debugLoggingOn: () => true,
                resolveAskBudget: () => ({ maxContext: 1000000, maxTokens: 65535, acceptsImages: true }),
                aiGenerateSummary: jest.fn(async () => 'Manual checkpoint summary.'),
            },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();

        // Select the existing session
        const selectEl = page.el.querySelector('.wb-chat-hist select');
        expect(selectEl).toBeTruthy();
        selectEl.value = stored.id;
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        await waitFor(() => page.el.querySelectorAll('.wb-msg-me').length === 2);

        // Context-usage ring & manual compact button are rendered
        expect(page.el.querySelector('.wb-ctx-ring')).toBeTruthy();
        const compactBtn = page.el.querySelector('.wb-compact-btn');
        expect(compactBtn).toBeTruthy();
        compactBtn.click();

        await waitFor(() => Boolean(page.el.querySelector('.wb-compact-divider')));
        const divider = page.el.querySelector('.wb-compact-divider');
        expect(divider.textContent).toContain('Context compacted');
        expect(divider.textContent).toContain('Manual checkpoint summary.');
        // Original turns remain preserved in UI!
        expect(page.el.querySelectorAll('.wb-msg-me')).toHaveLength(2);

        // Outbound history built from stored turns starts from the compaction checkpoint,
        // preserves the un-summarized last (user, ai) pair, and keeps strict role alternation.
        const compactIdx = stored.turns.findIndex(t => t.role === 'compaction');
        expect(compactIdx).toBe(2);
        const outboundHistory = buildAskHistory(stored.turns);
        expect(outboundHistory).toEqual([
            { role: 'user', content: '<context_summary>\nManual checkpoint summary.\n</context_summary>' },
            { role: 'assistant', content: 'Understood. Continuing from the compacted context summary.' },
            { role: 'user', content: 'Second question' },
            { role: 'assistant', content: 'Second detailed answer' },
        ]);
        expect(estimateMessageTokens(outboundHistory)).toBeGreaterThan(0);

        page.destroy();
    });

    test('manual compaction on a single tool-heavy turn summarizes the full turn and emits an assistant bridge for strict role alternation', async () => {
        const stored = {
            id: 's_single_heavy',
            kind: 'ask',
            title: 'Single heavy turn',
            updatedAt: Date.now(),
            turns: [
                { role: 'user', text: 'Inspect massive log', at: 1 },
                {
                    role: 'ai',
                    answer: 'Found root cause in line 900.',
                    toolMessages: [
                        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'wb_bash', arguments: '{"command":"cat /runtime/logs/server.log"}' } }] },
                        { role: 'tool', tool_call_id: 'c1', content: 'HUGE_LOG '.repeat(300) },
                    ],
                    at: 2,
                },
            ],
        };

        const sessions = {
            list: jest.fn(async () => [{ id: stored.id, kind: 'ask', title: stored.title, updatedAt: stored.updatedAt }]),
            get: jest.fn(async () => JSON.parse(JSON.stringify(stored))),
            update: jest.fn(async (_id, patch) => {
                Object.assign(stored, JSON.parse(JSON.stringify(patch)));
                return JSON.parse(JSON.stringify(stored));
            }),
        };

        const aiGenerateSummary = jest.fn(async ({ transcript }) => {
            expect(transcript).toContain('Inspect massive log');
            expect(transcript).toContain('Found root cause in line 900.');
            return 'Summarized entire heavy turn.';
        });

        const app = {
            sessions,
            history: { list: () => [], subscribe: () => () => {} },
            snapshot: () => ({ chat: { label: 'Alice', floors: 2 }, card: { name: 'Alice', books: [] }, preset: { name: 'Default' } }),
            settings: () => ({ ask: {} }),
            suggestions: () => [],
            toast: jest.fn(),
            go: jest.fn(),
            saveSettings: jest.fn(),
            source: {
                getContext: () => ({ getRequestHeaders: () => ({}) }),
                listRequests: async () => [],
                frontendLogCount: async () => 0,
                debugLoggingOn: () => true,
                resolveAskBudget: () => ({ maxContext: 1000000, maxTokens: 65535, acceptsImages: true }),
                aiGenerateSummary,
            },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();

        const selectEl = page.el.querySelector('.wb-chat-hist select');
        selectEl.value = stored.id;
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        await waitFor(() => Boolean(page.el.querySelector('.wb-compact-btn')));

        page.el.querySelector('.wb-compact-btn').click();
        await waitFor(() => Boolean(page.el.querySelector('.wb-compact-divider')));

        expect(stored.turns[stored.turns.length - 1].role).toBe('compaction');
        const nextHistory = buildAskHistory(stored.turns);
        expect(nextHistory).toEqual([
            { role: 'user', content: '<context_summary>\nSummarized entire heavy turn.\n</context_summary>' },
            { role: 'assistant', content: 'Understood. Continuing from the compacted context summary.' },
        ]);
        // Appending the next user prompt never creates two consecutive role:'user' messages
        const withNextUser = [...nextHistory, { role: 'user', content: 'Now fix it' }];
        for (let i = 1; i < withNextUser.length; i += 1) {
            expect(withNextUser[i].role === 'user' && withNextUser[i - 1].role === 'user').toBe(false);
        }

        page.destroy();
    });

    test('automatic pre-tool compaction inserts checkpoint before current user turn so follow-up history retains user(question) and ai(answer)', async () => {
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });

        const stored = {
            id: 's_auto_pre',
            kind: 'ask',
            title: 'Auto pre-tool',
            updatedAt: Date.now(),
            turns: [
                { role: 'user', text: 'Old question', at: 1 },
                { role: 'ai', answer: 'OLD_VERBOSE '.repeat(2600), at: 2 },
            ],
        };
        const sessions = {
            list: jest.fn(async () => [{ id: stored.id, kind: 'ask', title: stored.title, updatedAt: stored.updatedAt }]),
            get: jest.fn(async () => JSON.parse(JSON.stringify(stored))),
            update: jest.fn(async (_id, patch) => {
                Object.assign(stored, JSON.parse(JSON.stringify(patch)));
                return JSON.parse(JSON.stringify(stored));
            }),
        };

        const app = {
            sessions,
            history: { list: () => [], subscribe: () => () => {} },
            snapshot: () => ({ chat: { label: 'Alice', floors: 2 }, card: { name: 'Alice', books: [] }, preset: { name: 'Default' } }),
            settings: () => ({ ask: {} }),
            suggestions: () => [],
            toast: jest.fn(),
            go: jest.fn(),
            saveSettings: jest.fn(),
            source: {
                getContext: () => ({ getRequestHeaders: () => ({}) }),
                listRequests: async () => [],
                frontendLogCount: async () => 0,
                debugLoggingOn: () => true,
                resolveAskBudget: () => ({ maxContext: 8192, maxTokens: 2048, acceptsImages: true }),
                aiGenerateSummary: jest.fn(async () => 'Old exchange summarized.'),
                aiRequest: jest.fn(async () => ({ text: 'Current turn answer.', calls: [] })),
            },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();

        const selectEl = page.el.querySelector('.wb-chat-hist select');
        selectEl.value = stored.id;
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        await waitFor(() => page.el.querySelectorAll('.wb-msg-me').length === 1);

        const input = page.el.querySelector('textarea.wb-input');
        input.value = 'Current user question';
        page.el.querySelector('button.wb-send').click();
        await waitFor(() => stored.turns.some(t => t.answer === 'Current turn answer.'));

        // Order MUST be [Old user, Old ai, compaction, Current user, Current ai]
        expect(stored.turns.map(t => t.role)).toEqual(['user', 'ai', 'compaction', 'user', 'ai']);
        const followUpHistory = buildAskHistory(stored.turns);
        expect(followUpHistory).toEqual([
            { role: 'user', content: '<context_summary>\nOld exchange summarized.\n</context_summary>' },
            { role: 'assistant', content: 'Understood. Continuing from the compacted context summary.' },
            { role: 'user', content: 'Current user question' },
            { role: 'assistant', content: 'Current turn answer.' },
        ]);

        page.destroy();
    });

    test('automatic mid-turn Round-3 compaction trims pre-compaction toolMessages and places checkpoint before final ai turn', async () => {
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            if (url === '/api/ai/vfs/bash') {
                const tag = body.command.includes('round1')
                    ? `PRE_COMPACT_ROUND1_${'X'.repeat(11000)}`
                    : (body.command.includes('round2') ? `SURVIVING_ROUND2_OUTPUT_${'Y'.repeat(2500)}` : 'ROUND3_OUTPUT');
                return { ok: true, status: 200, json: async () => ({ exitCode: 0, stdout: tag, stderr: '', totalBytes: tag.length, totalLines: 1 }) };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });

        const stored = {
            id: 's_mid_turn',
            kind: 'ask',
            title: 'Mid-turn compact',
            updatedAt: Date.now(),
            turns: [],
        };
        const sessions = {
            list: jest.fn(async () => [{ id: stored.id, kind: 'ask', title: stored.title, updatedAt: stored.updatedAt }]),
            get: jest.fn(async () => JSON.parse(JSON.stringify(stored))),
            create: jest.fn(async (fields) => {
                Object.assign(stored, fields);
                return JSON.parse(JSON.stringify(stored));
            }),
            update: jest.fn(async (_id, patch) => {
                Object.assign(stored, JSON.parse(JSON.stringify(patch)));
                return JSON.parse(JSON.stringify(stored));
            }),
        };

        let round = 0;
        const app = {
            sessions,
            history: { list: () => [], subscribe: () => () => {} },
            snapshot: () => ({ chat: { label: 'Alice', floors: 2 }, card: { name: 'Alice', books: [] }, preset: { name: 'Default' } }),
            // Explicit concise systemPrompt keeps Round 1 below threshold (3686) so proactive compaction fires before Round 3 regardless of DEFAULT_ASK_SYSTEM_PROMPT changes.
            settings: () => ({ ask: { systemPrompt: 'You are a concise Workbench assistant.' } }),
            suggestions: () => [],
            toast: jest.fn(),
            go: jest.fn(),
            saveSettings: jest.fn(),
            source: {
                getContext: () => ({ getRequestHeaders: () => ({}) }),
                listRequests: async () => [],
                frontendLogCount: async () => 0,
                debugLoggingOn: () => true,
                // Small budget so proactive compaction triggers right before Round 3 (after Round 1 + Round 2!)
                resolveAskBudget: () => ({ maxContext: 6000, maxTokens: 2000, acceptsImages: true }),
                aiGenerateSummary: jest.fn(async () => 'Mid-turn summary covering user prompt and Round 1.'),
                aiRequest: jest.fn(async () => {
                    round += 1;
                    if (round === 1) {
                        return { text: '', calls: [{ id: 'c1', name: 'wb_bash', args: { command: 'echo round1' } }] };
                    }
                    if (round === 2) {
                        return { text: '', calls: [{ id: 'c2', name: 'wb_bash', args: { command: 'echo round2' } }] };
                    }
                    return { text: 'Final answer after mid-turn compaction.', calls: [] };
                }),
            },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();

        const selectEl = page.el.querySelector('.wb-chat-hist select');
        selectEl.value = stored.id;
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        await waitFor(() => Boolean(selectEl.value === stored.id));

        const input = page.el.querySelector('textarea.wb-input');
        input.value = 'Run multi-round check';
        page.el.querySelector('button.wb-send').click();
        await waitFor(() => stored.turns.some(t => t.answer === 'Final answer after mid-turn compaction.'));

        // Mid-turn compaction places checkpoint right before final ai turn
        expect(stored.turns.map(t => t.role)).toEqual(['user', 'compaction', 'ai']);
        const finalAiTurn = stored.turns[2];
        const persistedSerialized = JSON.stringify(finalAiTurn.toolMessages || []);
        // Pre-compaction Round 1 raw output MUST NOT leak into persisted toolMessages
        expect(persistedSerialized).not.toContain('PRE_COMPACT_ROUND1_');
        // Surviving Round 2 tail IS preserved
        expect(persistedSerialized).toContain('SURVIVING_ROUND2_OUTPUT');

        // Follow-up buildAskHistory transitions cleanly from <context_summary> (user) -> assistant(tool_calls) -> tool -> assistant(answer)
        const followUpHistory = buildAskHistory(stored.turns);
        expect(followUpHistory[0]).toEqual({
            role: 'user',
            content: '<context_summary>\nMid-turn summary covering user prompt and Round 1.\n</context_summary>',
        });
        expect(followUpHistory[1].role).toBe('assistant');
        expect(followUpHistory[followUpHistory.length - 1]).toEqual({
            role: 'assistant',
            content: 'Final answer after mid-turn compaction.',
        });
        expect(JSON.stringify(followUpHistory)).not.toContain('PRE_COMPACT_ROUND1_');

        // After mid-turn compaction leaving a standalone { role: 'ai' } turn,
        // the manual "Compact context now" button MUST remain available.
        const compactBtn = page.el.querySelector('button.wb-compact-btn');
        expect(compactBtn).not.toBeNull();

        page.destroy();
    });

    test('compactAgentHistory recursively bisects and merges sub-summaries on summarizer overflow without dropping earliest turns', async () => {
        const messages = [
            { role: 'system', content: 'System rules.' },
            { role: 'user', content: 'EARLIEST_CRITICAL_GOAL: fix character card' },
            { role: 'assistant', content: 'Checked card details A '.repeat(40) },
            { role: 'user', content: 'SECOND_GOAL: inspect lorebook' },
            { role: 'assistant', content: 'Checked lorebook details B '.repeat(40) },
            { role: 'user', content: 'Keep this tail turn intact' },
        ];

        const seenTranscripts = [];
        const generateSummary = jest.fn(async ({ transcript }) => {
            seenTranscripts.push(transcript);
            if (transcript.includes('[EARLIER SEGMENT SUMMARY]') && transcript.includes('[LATER SEGMENT SUMMARY]')) {
                return 'Merged summary covering EARLIEST_CRITICAL_GOAL and SECOND_GOAL.';
            }
            // Overflow whenever both segments are sent together in raw form
            if (transcript.includes('EARLIEST_CRITICAL_GOAL') && transcript.includes('SECOND_GOAL')) {
                throw new Error('prompt is too long: exceeds context window');
            }
            if (transcript.includes('EARLIEST_CRITICAL_GOAL')) {
                return 'Sub-summary 1: EARLIEST_CRITICAL_GOAL character card.';
            }
            if (transcript.includes('SECOND_GOAL')) {
                return 'Sub-summary 2: SECOND_GOAL lorebook.';
            }
            return 'Unexpected summary';
        });

        const res = await compactAgentHistory({ messages, generateSummary });
        expect(res.summaryText).toContain('EARLIEST_CRITICAL_GOAL');
        expect(res.summaryText).toContain('SECOND_GOAL');
        // 1 overflowing full call + 2 half sub-summaries + 1 merge call = 4 calls
        expect(generateSummary).toHaveBeenCalledTimes(4);
        expect(seenTranscripts.some(t => t.includes('[EARLIER SEGMENT SUMMARY]'))).toBe(true);
    });

    test('runAsk and buildAskHistory preserve final-turn native reasoning blocks and replay envelopes', async () => {
        const fetchFn = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            return { ok: true, status: 200, json: async () => ({}) };
        });

        const finalResp = {
            text: 'Final reasoned answer.',
            calls: [],
            reasoning: 'Deep chain of thought',
            signature: 'sig_abc123',
            reasoningBlocks: [{ type: 'thinking', thinking: 'Deep chain of thought', signature: 'sig_abc123' }],
            reasoningDetails: [{ type: 'reasoning.text', text: 'Deep chain of thought' }],
            nativeParts: [{ thought: true, text: 'Deep chain of thought', thoughtSignature: 'g_sig' }, { text: 'Final reasoned answer.' }],
            nativeContentBlocks: [{ type: 'thinking', thinking: 'Deep chain of thought', signature: 'sig_abc123' }, { type: 'text', text: 'Final reasoned answer.' }],
            responsesOutputItems: [{ type: 'reasoning', id: 'rs_1', summary: [] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Final reasoned answer.' }] }],
        };

        const res = await runAsk({
            question: 'Explain why',
            sessionId: 'sess_reasoning',
            turnId: 'turn_reasoning',
            request: jest.fn(async () => finalResp),
            fetchFn,
            context: { getRequestHeaders: () => ({}) },
        });

        expect(res.reasoning).toBe('Deep chain of thought');
        expect(res.signature).toBe('sig_abc123');
        expect(res.reasoningBlocks).toEqual(finalResp.reasoningBlocks);
        expect(res.reasoningDetails).toEqual(finalResp.reasoningDetails);
        expect(res.nativeParts).toEqual(finalResp.nativeParts);
        expect(res.nativeContentBlocks).toEqual(finalResp.nativeContentBlocks);
        expect(res.responsesOutputItems).toEqual(finalResp.responsesOutputItems);

        const replayHistory = buildAskHistory([
            { role: 'user', text: 'Explain why', at: 1 },
            {
                role: 'ai',
                answer: res.answer,
                reasoning: res.reasoning,
                signature: res.signature,
                reasoningBlocks: res.reasoningBlocks,
                reasoningDetails: res.reasoningDetails,
                nativeParts: res.nativeParts,
                nativeContentBlocks: res.nativeContentBlocks,
                responsesOutputItems: res.responsesOutputItems,
                at: 2,
            },
        ]);

        const assistantMsg = replayHistory.find(m => m.role === 'assistant');
        expect(assistantMsg).toMatchObject({
            role: 'assistant',
            content: 'Final reasoned answer.',
            reasoning: 'Deep chain of thought',
            signature: 'sig_abc123',
            reasoning_blocks: finalResp.reasoningBlocks,
            reasoning_details: finalResp.reasoningDetails,
            native_parts: finalResp.nativeParts,
            native_content_blocks: finalResp.nativeContentBlocks,
            responses_output_items: finalResp.responsesOutputItems,
        });
    });
});
