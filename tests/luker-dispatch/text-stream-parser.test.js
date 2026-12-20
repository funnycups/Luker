// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import {
    createTextStreamState,
    feedTextStreamChunk,
    finalizeTextStream,
    getTextStreamDisplayText,
    releaseTextStreamBuffers,
} from '../../src/luker-dispatch/text-stream-parser.js';

describe('Layer 2 text-stream-parser', () => {
    test('decodes multi-byte UTF-8 split across chunk boundaries without replacement chars', () => {
        const state = createTextStreamState({ api: 'openai', isStream: true });
        const sseBuf = Buffer.from(
            'data: {"choices":[{"index":0,"delta":{"content":"海潮🌊灯塔"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            'utf8',
        );
        const cut = sseBuf.indexOf(Buffer.from('🌊', 'utf8')) + 2;
        feedTextStreamChunk(state, sseBuf.subarray(0, cut));
        feedTextStreamChunk(state, sseBuf.subarray(cut));
        finalizeTextStream(state);

        expect(state.parseError).toBeNull();
        expect(state.text).toBe('海潮🌊灯塔');
        expect(state.text).not.toContain('\uFFFD');
    });

    test('parses non-stream JSON response and captures parsedRawNonStreamPayload', () => {
        const state = createTextStreamState({ api: 'claude', isStream: false });
        const raw = {
            id: 'msg-1',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'Hello Claude' }],
            stop_reason: 'end_turn',
        };
        feedTextStreamChunk(state, Buffer.from(JSON.stringify(raw), 'utf8'));
        finalizeTextStream(state);

        expect(state.parseError).toBeNull();
        expect(state.text).toBe('Hello Claude');
        expect(state.parsedTurn?.finishReason).toBe('stop');
        expect(state.parsedRawNonStreamPayload).toEqual(raw);

        releaseTextStreamBuffers(state, { preserveParsedTurn: false });
        expect(state.parsedTurn).toBeNull();
        expect(state.parsedRawNonStreamPayload).toBeNull();
        expect(state.sseBuffer).toBe('');
    });

    test('records ProtocolParseError on malformed non-streaming JSON response', () => {
        const state = createTextStreamState({ api: 'openai', isStream: false });
        feedTextStreamChunk(state, Buffer.from('{not valid json', 'utf8'));
        finalizeTextStream(state);

        expect(state.parseError).toMatchObject({ stage: 'json' });
        expect(state.text).toBe('');
    });

    test('accumulates legacy non-chat SSE and JSON frames (Kobold / NovelAI / TextGen)', () => {
        const sseState = createTextStreamState({ api: 'kobold', isStream: true });
        feedTextStreamChunk(sseState, Buffer.from('data: {"token":"Hello "}\n\n', 'utf8'));
        feedTextStreamChunk(sseState, Buffer.from('data: {"choices":[{"text":"world"}]}\n\ndata: [DONE]\n\n', 'utf8'));
        finalizeTextStream(sseState);
        expect(sseState.text).toBe('Hello world');

        const jsonState = createTextStreamState({ api: 'textgenerationwebui', isStream: false });
        feedTextStreamChunk(jsonState, Buffer.from('\n\n{"results":[{"text":"Legacy reply"}]}', 'utf8'));
        finalizeTextStream(jsonState);
        expect(jsonState.text).toBe('Legacy reply');
    });

    test('surfaces streaming tool-call preview only until tool calls complete or when masked', () => {
        const state = createTextStreamState({
            api: 'openai',
            isStream: true,
            streamingToolReply: { name: 'reply', argument: 'body', path: ['body'] },
        });
        feedTextStreamChunk(state, Buffer.from(
            'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"reply","arguments":"{\\"body\\":\\"你好"}}]}}]}\n\n',
            'utf8',
        ));
        expect(state.toolCallPreview).toBe('你好');
        expect(getTextStreamDisplayText(state)).toBe('你好');

        feedTextStreamChunk(state, Buffer.from(
            'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"世界\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
            'utf8',
        ));
        finalizeTextStream(state);
        expect(state.parsedTurn.toolCalls).toHaveLength(1);
        expect(getTextStreamDisplayText(state)).toBe('');
    });

    test('parses streaming and non-streaming openai_responses output_text while ignoring reasoning deltas', () => {
        const streamState = createTextStreamState({ api: 'openai_responses', isStream: true });
        const sse =
            `data: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1' } })}\n\n` +
            `data: ${JSON.stringify({ type: 'response.reasoning_text.delta', delta: 'thinking...' })}\n\n` +
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hel' })}\n\n` +
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'lo' })}\n\n` +
            `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`;
        feedTextStreamChunk(streamState, Buffer.from(sse, 'utf8'));
        finalizeTextStream(streamState);
        expect(streamState.text).toBe('Hello');

        const nonStreamState = createTextStreamState({ api: 'openai_responses', isStream: false });
        const payload = JSON.stringify({
            status: 'completed',
            output: [
                { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking...' }] },
                { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Full ' }, { type: 'output_text', text: 'answer.' }] },
            ],
        });
        feedTextStreamChunk(nonStreamState, Buffer.from(payload, 'utf8'));
        finalizeTextStream(nonStreamState);
        expect(nonStreamState.text).toBe('Full answer.');
    });
});
