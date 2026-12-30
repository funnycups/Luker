// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
    computeCompactionThreshold,
    isContextOverflowError,
    compactAgentHistory,
} from '../../public/scripts/extensions/workbench/model/compaction.js';
import { runAsk, buildAskHistory } from '../../public/scripts/extensions/workbench/model/ask.js';
import { hydrateMessagesForLlm } from '../../public/scripts/lib/multimodal-messages.js';

describe('Workbench Agent context compaction & upstream overflow recovery', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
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
