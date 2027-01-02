// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createProtocolStreamParser } from '../public/scripts/lib/protocol-parser/index.js';

const mockPowerUser = {
    smooth_streaming: true,
    smooth_streaming_speed: 100,
    smooth_streaming_no_think: false,
};

jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    power_user: mockPowerUser,
}));

jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    delay: jest.fn(async () => {}),
}));

/** @type {typeof import('../public/scripts/sse-stream.js').default} */
let EventSourceStream;
/** @type {typeof import('../public/scripts/sse-stream.js').SmoothEventSourceStream} */
let SmoothEventSourceStream;

beforeAll(async () => {
    const mod = await import('../public/scripts/sse-stream.js');
    EventSourceStream = mod.default;
    SmoothEventSourceStream = mod.SmoothEventSourceStream;
});

beforeEach(() => {
    global.document = { hasFocus: () => false };
});

/**
 * Pipe raw SSE text through SmoothEventSourceStream and collect all emitted MessageEvents.
 * @param {string} sseText
 * @returns {Promise<MessageEvent[]>}
 */
async function collectSmoothEvents(sseText) {
    const encoder = new TextEncoder();
    const input = new ReadableStream({
        start(controller) {
            controller.enqueue(encoder.encode(sseText));
            controller.close();
        },
    });
    const smooth = new SmoothEventSourceStream();
    const reader = input.pipeThrough(smooth).getReader();
    const events = [];
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
    }
    return events;
}

describe('SmoothEventSourceStream strict protocol compatibility', () => {
    test('Claude: preserves delta.type on split text_delta and thinking_delta frames for strict parser', async () => {
        const sse = [
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Plan"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-1"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi!"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ].join('');

        const events = await collectSmoothEvents(sse);
        const thinkingDeltas = events
            .map(e => JSON.parse(e.data))
            .filter(d => d.type === 'content_block_delta' && d.index === 0 && typeof d.delta?.thinking === 'string');
        const textDeltas = events
            .map(e => JSON.parse(e.data))
            .filter(d => d.type === 'content_block_delta' && d.index === 1 && typeof d.delta?.text === 'string');

        expect(thinkingDeltas).toHaveLength(4);
        expect(thinkingDeltas.every(d => d.delta.type === 'thinking_delta')).toBe(true);
        expect(textDeltas).toHaveLength(3);
        expect(textDeltas.every(d => d.delta.type === 'text_delta')).toBe(true);

        const parser = createProtocolStreamParser('claude');
        for (const evt of events) {
            const eventName = evt.type && evt.type !== 'message' ? evt.type : '';
            parser.feedFrame(evt.data, eventName);
        }
        const turn = parser.finish();
        expect(turn.reasoning).toBe('Plan');
        expect(turn.text).toBe('Hi!');
        expect(turn.reasoningBlocks).toEqual([{ type: 'thinking', thinking: 'Plan', signature: 'sig-1' }]);
        expect(turn.finishReason).toBe('stop');
    });

    test('Gemini: preserves empty candidates, terminal non-text candidates, and promptFeedback.blockReason', async () => {
        const sse = [
            'data: {"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"Think"},{"text":"Hello"}]}}]}\n\n',
            'data: {"candidates":[{"content":{"role":"model","parts":[]},"finishReason":"STOP"}]}\n\n',
            'data: {"candidates":[],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":4,"totalTokenCount":16}}\n\n',
        ].join('');

        const events = await collectSmoothEvents(sse);
        const parser = createProtocolStreamParser('makersuite');
        for (const evt of events) {
            parser.feedFrame(evt.data);
        }
        const turn = parser.finish();
        expect(turn.reasoning).toBe('Think');
        expect(turn.text).toBe('Hello');
        expect(turn.finishReason).toBe('stop');
        expect(turn.usage).toMatchObject({ prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 });

        const blockedSse = 'data: {"candidates":[],"promptFeedback":{"blockReason":"SAFETY"}}\n\n';
        const blockedEvents = await collectSmoothEvents(blockedSse);
        expect(blockedEvents).toHaveLength(1);
        const blockedParser = createProtocolStreamParser('makersuite');
        blockedParser.feedFrame(blockedEvents[0].data);
        expect(() => blockedParser.finish()).toThrow(expect.objectContaining({
            name: 'ProtocolParseError',
            stage: 'provider_error',
            location: 'promptFeedback.blockReason',
        }));
    });

    test('Gemini: passes snake_case function_call and inline_data intact and places thoughtSignature only on last split char', async () => {
        const sse = [
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hello","thoughtSignature":"sig-camel"}]}}]}\n\n',
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Ok","thought_signature":"sig-snake"}]}}]}\n\n',
            'data: {"candidates":[{"content":{"role":"model","parts":[{"function_call":{"id":"fc_1","name":"lookup","args":{"q":"tide"}}}]}}]}\n\n',
            'data: {"candidates":[{"content":{"role":"model","parts":[{"inline_data":{"mime_type":"image/png","data":"AQID"}}]},"finishReason":"STOP"}]}\n\n',
        ].join('');

        const events = await collectSmoothEvents(sse);
        const payloads = events.map(e => JSON.parse(e.data));

        // thoughtSignature / thought_signature must appear ONLY once (on last split char of each signed part)
        const camelSigParts = payloads
            .flatMap(p => p.candidates?.[0]?.content?.parts || [])
            .filter(part => part.thoughtSignature === 'sig-camel');
        const snakeSigParts = payloads
            .flatMap(p => p.candidates?.[0]?.content?.parts || [])
            .filter(part => part.thought_signature === 'sig-snake');
        expect(camelSigParts).toEqual([{ text: 'o', thoughtSignature: 'sig-camel' }]);
        expect(snakeSigParts).toEqual([{ text: 'k', thought_signature: 'sig-snake' }]);

        // snake_case function_call and inline_data survive intact
        const hasFnCall = payloads.some(p => p.candidates?.[0]?.content?.parts?.some(part => part.function_call?.name === 'lookup'));
        const hasInline = payloads.some(p => p.candidates?.[0]?.content?.parts?.some(part => part.inline_data?.mime_type === 'image/png'));
        expect(hasFnCall).toBe(true);
        expect(hasInline).toBe(true);

        // Verify strict parser receives full text, tool call, and finishReason cleanly
        const parser = createProtocolStreamParser('makersuite');
        for (const evt of events) {
            parser.feedFrame(evt.data);
        }
        const turn = parser.finish();
        expect(turn.text).toBe('HelloOk');
        expect(turn.toolCalls).toHaveLength(1);
        expect(turn.toolCalls[0].function.name).toBe('lookup');
        expect(turn.nativeFinishReason).toBe('STOP');
        // nativeParts should not be shattered into one part per character
        const textNativeParts = turn.nativeParts.filter(p => typeof p.text === 'string');
        expect(textNativeParts.length).toBeLessThanOrEqual(4);
    });

    test('Gemini: preserves empty-text signed parts and terminal finishReason on last split char only', async () => {
        const sse = [
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"🌊ok"}]},"finishReason":"STOP"}]}\n\n',
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"","thoughtSignature":"sig-tail"}]}}]}\n\n',
        ].join('');

        const events = await collectSmoothEvents(sse);
        const payloads = events.map(e => JSON.parse(e.data));
        // Only the final character of the first frame carries finishReason
        const withFinish = payloads.filter(p => p.candidates?.[0]?.finishReason === 'STOP');
        expect(withFinish).toHaveLength(1);
        expect(withFinish[0].candidates[0].content.parts[0].text).toBe('k');

        const parser = createProtocolStreamParser('makersuite');
        for (const evt of events) {
            parser.feedFrame(evt.data);
        }
        const turn = parser.finish();
        expect(turn.text).toBe('🌊ok');
        expect(turn.signature).toBe('sig-tail');
        expect(turn.finishReason).toBe('stop');
    });

    test('Cohere: splits and preserves thinking deltas and sibling fields on content-delta frames', async () => {
        const sse = [
            'event: message-start\ndata: {"type":"message-start","delta":{"message":{"role":"assistant"}}}\n\n',
            'event: content-delta\ndata: {"type":"content-delta","index":0,"delta":{"message":{"content":{"thinking":"Step"}}}}\n\n',
            'event: content-delta\ndata: {"type":"content-delta","index":1,"delta":{"message":{"content":{"text":"Done","extra":"keep"}}}}\n\n',
            'event: content-delta\ndata: {"type":"content-delta","index":2,"delta":{"message":{"content":{"other":"meta"}}}}\n\n',
            'event: message-end\ndata: {"type":"message-end","delta":{"finish_reason":"COMPLETE"}}\n\n',
        ].join('');

        const events = await collectSmoothEvents(sse);
        const payloads = events.map(e => JSON.parse(e.data));

        const thinkingFrames = payloads.filter(p => p.type === 'content-delta' && typeof p.delta?.message?.content?.thinking === 'string');
        const textFrames = payloads.filter(p => p.type === 'content-delta' && typeof p.delta?.message?.content?.text === 'string');
        const otherFrames = payloads.filter(p => p.type === 'content-delta' && p.delta?.message?.content?.other === 'meta');

        expect(thinkingFrames).toHaveLength(4);
        expect(textFrames).toHaveLength(4);
        expect(textFrames.every(p => p.delta.message.content.extra === 'keep')).toBe(true);
        expect(otherFrames).toHaveLength(1);

        const parser = createProtocolStreamParser('cohere');
        for (const evt of events) {
            const eventName = evt.type && evt.type !== 'message' ? evt.type : '';
            parser.feedFrame(evt.data, eventName);
        }
        const turn = parser.finish();
        expect(turn.reasoning).toBe('Step');
        expect(turn.text).toBe('Done');
        expect(turn.finishReason).toBe('stop');
    });

    test('OpenAI / OpenRouter: preserves astral emoji code points without lone surrogates and emits reasoning_details, tool_calls, images, finish_reason, and usage only once per chunk', async () => {
        const sse = [
            'data: {"choices":[{"index":0,"delta":{"reasoning":"🧠Think","reasoning_details":[{"type":"reasoning.text","text":"🧠Think","index":0}]}}]}\n\n',
            'data: {"choices":[{"index":0,"delta":{"reasoning":"!","content":"Hi🚀","reasoning_details":[{"type":"reasoning.text","text":"!","index":0}],"images":[{"type":"image_url","image_url":{"url":"data:image/png;base64,AA=="}}],"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"lookup","arguments":"{\\"q\\":\\"🌟\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
            'data: [DONE]\n\n',
        ].join('');

        const events = await collectSmoothEvents(sse);
        const jsonFrames = events.filter(e => e.data !== '[DONE]');

        // Every emitted JSON string and decoded delta text must be free of lone UTF-16 surrogates.
        for (const evt of jsonFrames) {
            expect(evt.data.isWellFormed()).toBe(true);
            const parsedFrame = JSON.parse(evt.data);
            const d = parsedFrame?.choices?.[0]?.delta;
            if (typeof d?.reasoning === 'string') {
                expect(d.reasoning.isWellFormed()).toBe(true);
            }
            if (typeof d?.content === 'string') {
                expect(d.content.isWellFormed()).toBe(true);
            }
        }

        const parser = createProtocolStreamParser('openrouter');
        for (const evt of events) {
            parser.feedFrame(evt.data);
        }
        const turn = parser.finish();
        expect(turn.reasoning).toBe('🧠Think!');
        expect(turn.text).toBe('Hi🚀');
        expect(turn.reasoningDetails).toMatchObject([
            { type: 'reasoning.text', text: '🧠Think!', index: 0 },
        ]);
        expect(turn.images).toEqual(['data:image/png;base64,AA==']);
        expect(turn.toolCalls).toEqual([
            {
                id: 'call_1',
                type: 'function',
                function: { name: 'lookup', arguments: '{"q":"🌟"}' },
            },
        ]);
        expect(turn.finishReason).toBe('tool_calls');
        expect(turn.usage).toMatchObject({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    });

    test('OpenAI Responses: splits output_text and reasoning summary deltas by Unicode code point', async () => {
        const sse = [
            'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}\n\n',
            'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"🧭Go"}\n\n',
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Ok🎉"}\n\n',
            'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":4,"output_tokens":3,"total_tokens":7}}}\n\n',
        ].join('');

        const events = await collectSmoothEvents(sse);
        const reasoningFrames = events
            .map(e => JSON.parse(e.data))
            .filter(p => p.type === 'response.reasoning_summary_text.delta');
        const textFrames = events
            .map(e => JSON.parse(e.data))
            .filter(p => p.type === 'response.output_text.delta');

        expect(reasoningFrames.map(f => f.delta)).toEqual(['🧭', 'G', 'o']);
        expect(textFrames.map(f => f.delta)).toEqual(['O', 'k', '🎉']);

        const parser = createProtocolStreamParser('openai_responses');
        for (const evt of events) {
            const eventName = evt.type && evt.type !== 'message' ? evt.type : '';
            parser.feedFrame(evt.data, eventName);
        }
        const turn = parser.finish();
        expect(turn.reasoning).toBe('🧭Go');
        expect(turn.text).toBe('Ok🎉');
        expect(turn.finishReason).toBe('stop');
        expect(turn.usage).toMatchObject({ prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 });
    });
});

describe('EventSourceStream', () => {
    async function readEvents(input) {
        const stream = new Response(input).body.pipeThrough(new EventSourceStream());
        const data = [];
        for await (const event of stream) {
            data.push(event.data);
        }
        return data;
    }

    test('accepts mixed LF, CR and CRLF blank lines without merging adjacent frames', async () => {
        const input = 'data: one\n\r\ndata: two\r\n\ndata: three\n\rdata: four\r\n\rdata: five\r\r\ndata: [DONE]\n\n';
        expect(await readEvents(input)).toEqual(['one', 'two', 'three', 'four', 'five', '[DONE]']);
    });

    test('a CRLF split between chunks remains a single line ending', async () => {
        const bytes = new TextEncoder().encode('id: 42\r\nevent: part\r\ndata: A\r\ndata: 界\n\r\ndata: B\r\n\r\n');
        const input = new ReadableStream({
            start(controller) {
                for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
                controller.close();
            },
        });
        const events = [];
        for await (const event of input.pipeThrough(new EventSourceStream())) {
            events.push([event.type, event.lastEventId, event.data]);
        }
        expect(events).toEqual([['part', '42', 'A\n界'], ['message', '42', 'B']]);
    });

    test('delivers complete JSON without a final blank line', async () => {
        expect(await readEvents('data: {"text":"end"}\n')).toEqual(['{"text":"end"}']);
    });

    test('delivers [DONE] without a trailing newline', async () => {
        expect(await readEvents('data: [DONE]')).toEqual(['[DONE]']);
    });

    test('drops truncated JSON and preserves earlier events', async () => {
        expect(await readEvents('data: {"text":"ok"}\n\ndata: {"text":')).toEqual(['{"text":"ok"}']);
    });

    test('leaves blank-line-terminated non-JSON events unchanged', async () => {
        expect(await readEvents('data: plain text\n\n')).toEqual(['plain text']);
    });
});
