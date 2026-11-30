// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { createCompletionServices } from '../public/scripts/custom-request-core.js';

function createServices({ tryParseStreamingError = jest.fn(), createGenerationParameters = async () => ({ generate_data: {} }) } = {}) {
    return createCompletionServices({
        getPresetManager: () => null,
        extractJsonFromData: (json) => json?.choices?.[0]?.message?.content ?? '{}',
        extractMessageFromData: (json) => json?.choices?.[0]?.message?.content ?? '',
        getGenerateUrl: (type) => `/api/generate/${type}`,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        getName1: () => 'User',
        getName2: () => 'Char',
        getTextGenServer: () => 'http://127.0.0.1:5000',
        createTextGenGenerationData: (_s, model, prompt, maxTokens) => ({ prompt, model, max_tokens: maxTokens }),
        getTextGenSettingNames: () => [],
        getTextGenSettings: () => ({}),
        extractReasoningFromData: () => '',
        formatInstructModeChat: (_n, content) => content,
        formatInstructModePrompt: () => '',
        getInstructStoppingSequences: () => [],
        tryParseStreamingError,
        createGenerationParameters,
        isOpenAIConnectionPresetField: () => false,
        getOpenAISettingsToUpdate: () => ({}),
        getOpenAISettings: () => ({}),
    });
}

function makeRawSseResponse(sseText, headers = { 'content-type': 'text/event-stream' }) {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(encoder.encode(sseText));
            controller.close();
        },
    });
    return new Response(body, { status: 200, headers });
}

describe('ChatCompletionService SSE and error handling', () => {
    const origFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = origFetch;
    });

    test('passes MessageEvent.type (named SSE event) to streamParser.feedFrame', async () => {
        const { ChatCompletionService } = createServices();
        // Cohere v2 frames whose event type is carried ONLY in the SSE `event:` header
        const sse = [
            'event: message-start\ndata: {"delta":{"message":{"role":"assistant"}}}\n\n',
            'event: content-delta\ndata: {"delta":{"message":{"content":{"text":"Hello from SSE type"}}}}\n\n',
            'event: message-end\ndata: {"delta":{"finish_reason":"COMPLETE"}}\n\n',
        ].join('');
        globalThis.fetch = jest.fn(async () => makeRawSseResponse(sse));

        const genFactory = await ChatCompletionService.sendRequest({
            stream: true,
            chat_completion_source: 'cohere',
            model: 'command-a-03-2025',
            messages: [{ role: 'user', content: 'hi' }],
        });

        const chunks = [];
        for await (const chunk of genFactory()) {
            chunks.push(chunk);
        }
        const last = chunks[chunks.length - 1];
        expect(last.text).toBe('Hello from SSE type');
        expect(last.state.finishReason).toBe('stop');
    });
});
