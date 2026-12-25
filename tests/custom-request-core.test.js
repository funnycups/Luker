// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { createCompletionServices } from '../public/scripts/custom-request-core.js';
import { settingsForCustomRequest } from '../public/scripts/custom-providers.js';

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

    test('non-streaming extractData=false rejects HTTP 200 quota_error, moderation, and detail bodies while allowing valid choices with moderation metadata', async () => {
        const { ChatCompletionService } = createServices();

        const errorPayloads = [
            [{ quota_error: true }, /Quota error/i],
            [{ quota_error: 'Daily quota exceeded' }, /Daily quota exceeded/],
            [{ moderation: { message: 'Flagged by moderation' } }, /Flagged by moderation/],
            [{ detail: 'Rate limit exceeded' }, /Rate limit exceeded/],
        ];
        for (const [payload, expectedRegex] of errorPayloads) {
            globalThis.fetch = jest.fn(async () => new Response(JSON.stringify(payload), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            }));
            await expect(ChatCompletionService.sendRequest({
                stream: false,
                chat_completion_source: 'openai',
                model: 'gpt-4o',
                messages: [{ role: 'user', content: 'hi' }],
            }, false)).rejects.toThrow(expectedRegex);
        }

        const validPayload = {
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            error: false,
            quota_error: false,
            moderation: false,
            detail: '',
        };
        globalThis.fetch = jest.fn(async () => new Response(JSON.stringify(validPayload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        }));
        const raw = await ChatCompletionService.sendRequest({
            stream: false,
            chat_completion_source: 'openai',
            model: 'gpt-4o',
            messages: [{ role: 'user', content: 'hi' }],
        }, false);
        expect(raw).toEqual(validPayload);

        // Falsy `error: false` must not shadow a truthy `detail` error
        globalThis.fetch = jest.fn(async () => new Response(JSON.stringify({
            error: false,
            detail: 'Backend detail failure',
        }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        }));
        await expect(ChatCompletionService.sendRequest({
            stream: false,
            chat_completion_source: 'openai',
            model: 'gpt-4o',
            messages: [{ role: 'user', content: 'hi' }],
        }, false)).rejects.toThrow(/Backend detail failure/);

        // Cohere v2 object `message` envelope counts as a known success envelope
        const cohereValid = {
            id: 'cohere-1',
            message: { role: 'assistant', content: [{ type: 'text', text: 'cohere ok' }] },
            moderation: { flagged: false },
        };
        globalThis.fetch = jest.fn(async () => new Response(JSON.stringify(cohereValid), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        }));
        const cohereRaw = await ChatCompletionService.sendRequest({
            stream: false,
            chat_completion_source: 'cohere',
            model: 'command-a-03-2025',
            messages: [{ role: 'user', content: 'hi' }],
        }, false);
        expect(cohereRaw).toEqual(cohereValid);

        // Streaming JSON fallback also surfaces HTTP 200 JSON error bodies before protocol parsing
        for (const [payload, expectedRegex] of [
            [{ quota_error: true }, /Quota error/i],
            [{ error: false, detail: 'Rate limit exceeded' }, /Rate limit exceeded/],
        ]) {
            globalThis.fetch = jest.fn(async () => new Response(JSON.stringify(payload), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            }));
            const genFactory = await ChatCompletionService.sendRequest({
                stream: true,
                chat_completion_source: 'openai',
                model: 'gpt-4o',
                messages: [{ role: 'user', content: 'hi' }],
            });
            await expect((async () => {
                for await (const chunk of genFactory()) {
                    expect(chunk).toBeDefined();
                }
            })()).rejects.toThrow(expectedRegex);
        }
    });

    test('streaming exposes toolSignatures on state and invokes tryParseStreamingError with quiet:true on frames', async () => {
        const tryParseStreamingError = jest.fn((_resp, rawData) => {
            const parsed = JSON.parse(rawData);
            if (parsed.quota_error) {
                throw new Error('Quota error');
            }
        });
        const { ChatCompletionService } = createServices({ tryParseStreamingError });

        // Normal OpenRouter stream with encrypted tool signature
        const okSse = [
            `data: ${JSON.stringify({
                choices: [{
                    index: 0,
                    delta: {
                        content: 'ok',
                        reasoning_details: [{ type: 'reasoning.encrypted', id: 'call_9', data: 'enc-sig-9' }],
                    },
                }],
            })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
        ].join('');
        globalThis.fetch = jest.fn(async () => makeRawSseResponse(okSse));

        const genFactory = await ChatCompletionService.sendRequest({
            stream: true,
            chat_completion_source: 'openrouter',
            model: 'anthropic/claude-opus-4-6',
            messages: [{ role: 'user', content: 'hi' }],
        });
        const chunks = [];
        for await (const chunk of genFactory()) {
            chunks.push(chunk);
        }
        expect(tryParseStreamingError).toHaveBeenCalledWith(expect.any(Response), expect.any(String), { quiet: true });
        expect(chunks[chunks.length - 1].state.toolSignatures).toEqual({ call_9: 'enc-sig-9' });

        // Streaming error frame intercepted via tryParseStreamingError
        const quotaSse = 'data: {"quota_error":true}\n\n';
        globalThis.fetch = jest.fn(async () => makeRawSseResponse(quotaSse));
        const errGenFactory = await ChatCompletionService.sendRequest({
            stream: true,
            chat_completion_source: 'claude',
            model: 'claude-sonnet-4-5',
            messages: [{ role: 'user', content: 'hi' }],
        });
        await expect((async () => {
            for await (const chunk of errGenFactory()) {
                expect(chunk).toBeDefined();
            }
        })()).rejects.toThrow('Quota error');
    });

    test('presetToGeneratePayload reconciles inherited sticky Gemini toggles when overridePayload injects tools or switches model', async () => {
        const { ChatCompletionService } = createServices({
            createGenerationParameters: async (settings, model) => ({
                generate_data: {
                    model: model || 'gemini-2.5-flash',
                    chat_completion_source: settings.chat_completion_source || 'makersuite',
                    enable_web_search: true,
                    request_images: true,
                },
            }),
        });
        const result = await ChatCompletionService.presetToGeneratePayload(
            {},
            {},
            {
                chat_completion_source: 'makersuite',
                model: 'gemini-2.5-flash',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
            },
        );
        expect(result.request_images).toBe(false);
        expect(result.enable_web_search).toBe(false);
        expect(result.tools).toHaveLength(1);
    });

    test('presetToGeneratePayload preserves explicit empty responses_url and provider fields instead of falling back to global oai_settings', async () => {
        let capturedSettings = null;
        const { ChatCompletionService } = createCompletionServices({
            getPresetManager: () => null,
            extractJsonFromData: () => '{}',
            extractMessageFromData: () => '',
            getGenerateUrl: (type) => `/api/generate/${type}`,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            getName1: () => 'User',
            getName2: () => 'Char',
            getTextGenServer: () => '',
            createTextGenGenerationData: () => ({}),
            getTextGenSettingNames: () => [],
            getTextGenSettings: () => ({}),
            extractReasoningFromData: () => '',
            formatInstructModeChat: (_n, content) => content,
            formatInstructModePrompt: () => '',
            getInstructStoppingSequences: () => [],
            tryParseStreamingError: jest.fn(),
            createGenerationParameters: async (settings, model) => {
                capturedSettings = structuredClone(settings);
                return {
                    generate_data: {
                        model,
                        chat_completion_source: settings.chat_completion_source,
                        responses_url: settings.responses_url,
                        azure_base_url: settings.azure_base_url,
                    },
                };
            },
            isOpenAIConnectionPresetField: () => false,
            getOpenAISettingsToUpdate: () => ({}),
            getOpenAISettings: () => ({
                chat_completion_source: 'openai_responses',
                responses_url: 'https://stale-third-party-relay.example/v1',
                azure_base_url: 'https://stale-azure.example',
            }),
        });

        const payload = await ChatCompletionService.presetToGeneratePayload({}, {}, {
            chat_completion_source: 'openai_responses',
            model: 'gpt-5',
            messages: [{ role: 'user', content: 'hi' }],
            responses_url: '',
            azure_base_url: '',
        });

        expect(capturedSettings.responses_url).toBe('');
        expect(capturedSettings.azure_base_url).toBe('');
        expect(payload.responses_url).toBe('');
        expect(payload.azure_base_url).toBe('');
    });

    test('presetToGeneratePayload substitutes macros in custom_include_* without letting overridePayload overwrite with raw templates', async () => {
        const substituteParams = jest.fn((str) => String(str ?? '').replace(/\{\{user\}\}/g, 'Alice'));
        const { ChatCompletionService } = createCompletionServices({
            getPresetManager: () => null,
            extractJsonFromData: () => '{}',
            extractMessageFromData: () => '',
            getGenerateUrl: (type) => `/api/generate/${type}`,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            getName1: () => 'Alice',
            getName2: () => 'Bob',
            getTextGenServer: () => '',
            createTextGenGenerationData: () => ({}),
            getTextGenSettingNames: () => [],
            getTextGenSettings: () => ({}),
            extractReasoningFromData: () => '',
            formatInstructModeChat: (_n, content) => content,
            formatInstructModePrompt: () => '',
            getInstructStoppingSequences: () => [],
            tryParseStreamingError: jest.fn(),
            substituteParams,
            createGenerationParameters: async (settings, model) => ({
                generate_data: {
                    model,
                    chat_completion_source: settings.chat_completion_source,
                    custom_include_body: substituteParams(settings.custom_include_body),
                    custom_exclude_body: substituteParams(settings.custom_exclude_body),
                    custom_include_headers: substituteParams(settings.custom_include_headers),
                },
            }),
            isOpenAIConnectionPresetField: () => false,
            getOpenAISettingsToUpdate: () => ({}),
            getOpenAISettings: () => ({
                chat_completion_source: 'custom',
                custom_include_body: '',
                custom_exclude_body: '',
                custom_include_headers: '',
            }),
        });

        const payload = await ChatCompletionService.presetToGeneratePayload({}, {}, {
            chat_completion_source: 'custom',
            model: 'gpt-5',
            messages: [{ role: 'user', content: 'hi' }],
            custom_include_body: 'user: {{user}}',
            custom_exclude_body: '- {{user}}_field',
            custom_include_headers: 'X-User: {{user}}',
        });

        expect(payload.custom_include_body).toBe('user: Alice');
        expect(payload.custom_exclude_body).toBe('- Alice_field');
        expect(payload.custom_include_headers).toBe('X-User: Alice');
    });

    test('sendRequest attaches HTTP status and retryAfter to non-ok errors for retry handling', async () => {
        const { ChatCompletionService } = createServices();
        globalThis.fetch = jest.fn(async () => new Response(JSON.stringify({ error: { message: 'Overloaded' } }), {
            status: 503,
            headers: { 'content-type': 'application/json', 'Retry-After': '2' },
        }));

        await expect(ChatCompletionService.sendRequest({
            stream: false,
            chat_completion_source: 'openai',
            model: 'gpt-5',
            messages: [{ role: 'user', content: 'hi' }],
        })).rejects.toMatchObject({
            message: 'Overloaded',
            status: 503,
            retryAfter: '2',
        });
    });

    test('presetToGeneratePayload clears main-chat connection fields before createGenerationParameters on cross-source or isolated overrides', async () => {
        const captured = [];
        const { ChatCompletionService } = createCompletionServices({
            getPresetManager: () => null,
            extractJsonFromData: () => '{}',
            extractMessageFromData: () => '',
            getGenerateUrl: (type) => `/api/generate/${type}`,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            getName1: () => 'User',
            getName2: () => 'Char',
            getTextGenServer: () => '',
            createTextGenGenerationData: () => ({}),
            getTextGenSettingNames: () => [],
            getTextGenSettings: () => ({}),
            extractReasoningFromData: () => '',
            formatInstructModeChat: (_n, content) => content,
            formatInstructModePrompt: () => '',
            getInstructStoppingSequences: () => [],
            tryParseStreamingError: jest.fn(),
            createGenerationParameters: async (settings, model) => {
                captured.push(structuredClone(settings));
                return {
                    generate_data: {
                        model,
                        chat_completion_source: settings.chat_completion_source,
                        base_url: settings.base_url,
                        reverse_proxy: settings.reverse_proxy,
                        proxy_password: settings.proxy_password,
                        secret_id: settings.secret_id,
                        custom_include_headers: settings.custom_include_headers,
                    },
                };
            },
            isOpenAIConnectionPresetField: () => false,
            getOpenAISettingsToUpdate: () => ({}),
            getOpenAISettings: () => ({
                chat_completion_source: 'openai',
                base_url: 'https://main-oai-base.example/v1',
                reverse_proxy: 'https://main-oai-proxy.example/v1',
                proxy_password: 'main-proxy-secret',
                secret_id: 'sec-main-oai',
                custom_include_headers: 'X-Main-Secret: leak',
            }),
        });

        // 1. Cross-source request clears all main-chat connection fields before createGenerationParameters
        const claudePayload = await ChatCompletionService.presetToGeneratePayload({}, {}, {
            chat_completion_source: 'claude',
            model: 'claude-sonnet-4-5',
            messages: [{ role: 'user', content: 'hi' }],
        });
        expect(captured[0]).toMatchObject({
            chat_completion_source: 'claude',
            base_url: '',
            reverse_proxy: '',
            proxy_password: '',
            custom_include_headers: '',
        });
        expect(captured[0].secret_id).toBeUndefined();
        expect(claudePayload.reverse_proxy).toBe('');
        expect(claudePayload.proxy_password).toBe('');
        expect(claudePayload.base_url).toBe('');
        expect(claudePayload.custom_include_headers).toBe('');
        expect(claudePayload).not.toHaveProperty('secret_id');

        // 2. Same-source isolated direct profile override clears main proxy/headers and applies only explicit override fields
        const isolatedPayload = await ChatCompletionService.presetToGeneratePayload({}, {}, {
            chat_completion_source: 'openai',
            model: 'gpt-5',
            messages: [{ role: 'user', content: 'hi' }],
            base_url: 'https://isolated-profile.example/v1',
            reverse_proxy: '',
            proxy_password: '',
            secret_id: 'sec-isolated',
        });
        expect(captured[1]).toMatchObject({
            chat_completion_source: 'openai',
            base_url: 'https://isolated-profile.example/v1',
            reverse_proxy: '',
            proxy_password: '',
            secret_id: 'sec-isolated',
            custom_include_headers: '',
        });
        expect(isolatedPayload.base_url).toBe('https://isolated-profile.example/v1');
        expect(isolatedPayload.secret_id).toBe('sec-isolated');
        expect(isolatedPayload.reverse_proxy).toBe('');
        expect(isolatedPayload.proxy_password).toBe('');
        expect(isolatedPayload.custom_include_headers).toBe('');
    });

    test('sendRequest integrates luker_plain_text_tools WS metadata for non-streaming and streaming responses and throws on parse_failed', async () => {
        let metaPayload = null;
        const { ChatCompletionService } = createCompletionServices({
            getPresetManager: () => null,
            extractJsonFromData: (json) => json?.choices?.[0]?.message?.content ?? '{}',
            extractMessageFromData: (json) => json?.choices?.[0]?.message?.content ?? '',
            getGenerateUrl: (type) => `/api/generate/${type}`,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            getName1: () => 'User',
            getName2: () => 'Char',
            getTextGenServer: () => '',
            createTextGenGenerationData: () => ({}),
            getTextGenSettingNames: () => [],
            getTextGenSettings: () => ({}),
            extractReasoningFromData: () => '',
            formatInstructModeChat: (_n, content) => content,
            formatInstructModePrompt: () => '',
            getInstructStoppingSequences: () => [],
            tryParseStreamingError: jest.fn(),
            createGenerationParameters: async () => ({ generate_data: {} }),
            isOpenAIConnectionPresetField: () => false,
            getOpenAISettingsToUpdate: () => ({}),
            getOpenAISettings: () => ({}),
            getLukerResponseMeta: () => metaPayload,
            onLukerResponseMeta: (_res, listener) => {
                if (metaPayload) listener(metaPayload);
                return () => {};
            },
        });

        const ptRequest = {
            chat_completion_source: 'openai',
            model: 'gpt-5',
            messages: [{ role: 'user', content: 'lookup weather' }],
            luker_plain_text_tools: {
                mode: 'prompt_xml',
                tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
            },
        };

        // 1. Non-streaming parsed tool call returns stripped displayText + toolCalls
        metaPayload = {
            plain_text_function_call: {
                enabled: true,
                status: 'parsed',
                displayText: 'Checking weather...',
                toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"city":"Tokyo"}' } }],
            },
        };
        globalThis.fetch = jest.fn(async () => new Response(JSON.stringify({
            choices: [{ index: 0, message: { role: 'assistant', content: 'Checking weather... <tool_call>raw</tool_call>' }, finish_reason: 'stop' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } }));

        const nonStreamResult = await ChatCompletionService.sendRequest({ ...ptRequest, stream: false });
        expect(nonStreamResult.content).toBe('Checking weather...');
        expect(nonStreamResult.toolCalls).toEqual([
            { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"city":"Tokyo"}' } },
        ]);

        // 2. Non-streaming parse_failed throws explicitly
        metaPayload = {
            plain_text_function_call: {
                enabled: true,
                status: 'parse_failed',
                error: 'Invalid JSON arguments in plain-text tool call',
            },
        };
        await expect(ChatCompletionService.sendRequest({ ...ptRequest, stream: false }))
            .rejects.toThrow(/Invalid JSON arguments/);

        // 3. Streaming SSE parsed tool call yields stripped displayText + toolCalls
        metaPayload = {
            plain_text_function_call: {
                enabled: true,
                status: 'parsed',
                displayText: 'Stream clean text',
                toolCalls: [{ id: 'call_2', type: 'function', function: { name: 'lookup', arguments: '{"city":"Kyoto"}' } }],
            },
        };
        const sse = [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Stream clean text <tool_call>raw</tool_call>' } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
        ].join('');
        globalThis.fetch = jest.fn(async () => makeRawSseResponse(sse));

        const genFactory = await ChatCompletionService.sendRequest({ ...ptRequest, stream: true });
        const chunks = [];
        for await (const chunk of genFactory()) {
            chunks.push(chunk);
        }
        const terminal = chunks.at(-1);
        expect(terminal.text).toBe('Stream clean text');
        expect(terminal.toolCalls).toEqual([
            { id: 'call_2', type: 'function', function: { name: 'lookup', arguments: '{"city":"Kyoto"}' } },
        ]);
        expect(terminal.state.finishReason).toBe('tool_calls');

        // 4. Streaming SSE parse_failed throws explicitly
        metaPayload = {
            plain_text_function_call: {
                enabled: true,
                status: 'parse_failed',
                error: 'Malformed XML tool block',
            },
        };
        globalThis.fetch = jest.fn(async () => makeRawSseResponse(sse));
        const badGenFactory = await ChatCompletionService.sendRequest({ ...ptRequest, stream: true });
        await expect((async () => {
            for await (const chunk of badGenFactory()) {
                expect(chunk).toBeDefined();
            }
        })()).rejects.toThrow(/Malformed XML tool block/);
    });

    test('direct customConnection calls use snapshot custom_url when main chat has a different custom_url while preserving ordinary explicit custom_url overrides and other connection fields', async () => {
        const capturedSettings = [];
        const { ChatCompletionService } = createCompletionServices({
            getPresetManager: () => ({
                ensurePresetHydrated: async () => {},
                getCompletionPresetByName: () => ({}),
            }),
            extractJsonFromData: (json) => json?.choices?.[0]?.message?.content ?? '{}',
            extractMessageFromData: (json) => json?.choices?.[0]?.message?.content ?? '',
            getGenerateUrl: (type) => `/api/generate/${type}`,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            getName1: () => 'User',
            getName2: () => 'Char',
            getTextGenServer: () => '',
            createTextGenGenerationData: () => ({}),
            getTextGenSettingNames: () => [],
            getTextGenSettings: () => ({}),
            extractReasoningFromData: () => '',
            formatInstructModeChat: (_n, content) => content,
            formatInstructModePrompt: () => '',
            getInstructStoppingSequences: () => [],
            tryParseStreamingError: jest.fn(),
            settingsForCustomRequest,
            createGenerationParameters: async (settings, model) => {
                capturedSettings.push(structuredClone(settings));
                return {
                    generate_data: {
                        model,
                        chat_completion_source: settings.chat_completion_source,
                        custom_url: settings.custom_url,
                        responses_url: settings.responses_url,
                        azure_api_version: settings.azure_api_version,
                    },
                };
            },
            isOpenAIConnectionPresetField: () => false,
            getOpenAISettingsToUpdate: () => ({}),
            getOpenAISettings: () => ({
                chat_completion_source: 'custom',
                custom_url: 'https://main-chat-a.example/v1',
                responses_url: 'https://responses-main.example/v1',
                azure_api_version: '2025-01-01-preview',
            }),
        });

        const customConnection = {
            version: 1,
            provider: { id: 'ext:provider-b', label: 'Provider B' },
            models: { mode: 'discover', suggestions: [] },
            auth: { mode: 'bearer', required: true },
            credential: {
                mode: 'reference',
                key: 'api_key_custom',
                id: 'sec-b',
                endpoint: 'https://snapshot-b.example/v1',
            },
            settings: {
                custom_url: 'https://snapshot-b.example/v1',
                custom_model: 'model-b',
                custom_include_headers: '',
                custom_include_body: '',
                custom_exclude_body: '',
                custom_prompt_post_processing: '',
            },
        };

        // 1. Direct presetToGeneratePayload with customConnection (no chat_completion_source or custom_url in overridePayload)
        const directPayload = await ChatCompletionService.presetToGeneratePayload(
            {},
            {},
            { messages: [{ role: 'user', content: 'hello' }] },
            customConnection,
        );
        expect(capturedSettings[0].custom_url).toBe('https://snapshot-b.example/v1');
        expect(directPayload.chat_completion_source).toBe('custom');
        expect(directPayload.custom_url).toBe('https://snapshot-b.example/v1');
        expect(directPayload.model).toBe('model-b');
        expect(directPayload.responses_url).toBe('https://responses-main.example/v1');
        expect(directPayload.azure_api_version).toBe('2025-01-01-preview');

        // 2. Direct processRequest with customConnection also uses snapshot custom_url B without throwing
        globalThis.fetch = jest.fn(async () => new Response(JSON.stringify({
            choices: [{ index: 0, message: { role: 'assistant', content: 'from-b' }, finish_reason: 'stop' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } }));

        const processRes = await ChatCompletionService.processRequest(
            { stream: false, messages: [{ role: 'user', content: 'hello' }] },
            { customConnection },
            true,
        );
        expect(processRes.content).toBe('from-b');
        const sentBody = JSON.parse(globalThis.fetch.mock.calls[0][1].body);
        expect(sentBody.custom_url).toBe('https://snapshot-b.example/v1');
        expect(sentBody.model).toBe('model-b');

        // 3. Explicit unapproved custom_url override WITH customConnection is still rejected by settingsForCustomRequest
        await expect(ChatCompletionService.presetToGeneratePayload(
            {},
            {},
            {
                messages: [{ role: 'user', content: 'hello' }],
                custom_url: 'https://unapproved-c.example/v1',
            },
            customConnection,
        )).rejects.toThrow('An API root override requires an explicit credential binding.');

        // 4. Ordinary explicit custom_url override WITHOUT customConnection still works and preserves other connection fields
        const explicitOverridePayload = await ChatCompletionService.presetToGeneratePayload(
            {},
            {},
            {
                chat_completion_source: 'custom',
                model: 'manual-model',
                custom_url: 'https://explicit-override.example/v1',
                messages: [{ role: 'user', content: 'hello' }],
            },
        );
        expect(explicitOverridePayload.custom_url).toBe('https://explicit-override.example/v1');
        expect(explicitOverridePayload.responses_url).toBe('https://responses-main.example/v1');
        expect(explicitOverridePayload.azure_api_version).toBe('2025-01-01-preview');

        // 5. Ordinary non-cross-source call WITHOUT customConnection or explicit custom_url still inherits main custom_url
        const inheritedPayload = await ChatCompletionService.presetToGeneratePayload(
            {},
            {},
            {
                model: 'manual-model',
                messages: [{ role: 'user', content: 'hello' }],
            },
        );
        expect(inheritedPayload.custom_url).toBe('https://main-chat-a.example/v1');
    });

    test('presetToGeneratePayload clears inherited custom_provider_state on explicit custom_url/secret_id overrides and restores parked Manual snapshot when targeting custom without custom_url', async () => {
        const capturedSettings = [];
        let liveOaiSettings = {};
        const { ChatCompletionService } = createCompletionServices({
            getPresetManager: () => null,
            extractJsonFromData: () => '{}',
            extractMessageFromData: () => '',
            getGenerateUrl: (type) => `/api/generate/${type}`,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            getName1: () => 'User',
            getName2: () => 'Char',
            getTextGenServer: () => '',
            createTextGenGenerationData: () => ({}),
            getTextGenSettingNames: () => [],
            getTextGenSettings: () => ({}),
            extractReasoningFromData: () => '',
            formatInstructModeChat: (_n, content) => content,
            formatInstructModePrompt: () => '',
            getInstructStoppingSequences: () => [],
            tryParseStreamingError: jest.fn(),
            createGenerationParameters: async (settings, model) => {
                capturedSettings.push(structuredClone(settings));
                return {
                    generate_data: {
                        model,
                        chat_completion_source: settings.chat_completion_source,
                        custom_url: settings.custom_url,
                        custom_include_headers: settings.custom_include_headers,
                        secret_id: settings.secret_id,
                    },
                };
            },
            isOpenAIConnectionPresetField: () => false,
            getOpenAISettingsToUpdate: () => ({}),
            getOpenAISettings: () => liveOaiSettings,
        });

        // 1. Main chat is on active managed Custom; caller overrides custom_url/secret_id without custom_provider_state -> clears inherited custom_provider_state.
        liveOaiSettings = {
            chat_completion_source: 'custom',
            custom_url: 'https://main-managed.example/v1',
            custom_model: 'main-model',
            custom_provider_state: {
                version: 1,
                active: {
                    provider: null,
                    models: { mode: 'discover', suggestions: [] },
                    auth: { mode: 'bearer', required: true },
                    credential: { mode: 'reference', key: 'api_key_custom', id: 'sec-main', endpoint: 'https://main-managed.example/v1' },
                },
                manual: null,
                drafts: {},
            },
        };

        await ChatCompletionService.presetToGeneratePayload({}, {}, {
            chat_completion_source: 'custom',
            custom_url: 'https://caller-override.example/v1',
            secret_id: 'sec-caller',
            model: 'caller-model',
            messages: [{ role: 'user', content: 'hi' }],
        });
        expect(capturedSettings[0].custom_url).toBe('https://caller-override.example/v1');
        expect(capturedSettings[0].secret_id).toBe('sec-caller');
        expect(capturedSettings[0].custom_provider_state).toBeUndefined();

        // 2. Main chat switched to openai (parked Custom state in manual, flat custom_url cleared); caller requests custom without custom_url -> restores parked Manual snapshot.
        liveOaiSettings = {
            chat_completion_source: 'openai',
            custom_url: '',
            custom_model: '',
            custom_include_headers: '',
            custom_include_body: '',
            custom_exclude_body: '',
            custom_prompt_post_processing: '',
            custom_provider_state: {
                version: 1,
                active: null,
                manual: {
                    version: 1,
                    provider: null,
                    models: { mode: 'discover', suggestions: [] },
                    auth: { mode: 'bearer', required: false },
                    credential: { mode: 'reference', key: 'api_key_custom', id: 'sec-parked', endpoint: 'https://parked-manual.example/v1' },
                    settings: {
                        custom_url: 'https://parked-manual.example/v1',
                        custom_model: 'parked-model',
                        custom_include_headers: 'X-Parked: 1',
                        custom_include_body: '',
                        custom_exclude_body: '',
                        custom_prompt_post_processing: '',
                    },
                },
                drafts: {},
            },
        };

        const parkedPayload = await ChatCompletionService.presetToGeneratePayload({}, {}, {
            chat_completion_source: 'custom',
            messages: [{ role: 'user', content: 'hi' }],
        });
        expect(capturedSettings[1].custom_url).toBe('https://parked-manual.example/v1');
        expect(capturedSettings[1].custom_include_headers).toBe('X-Parked: 1');
        expect(capturedSettings[1].custom_provider_state?.active?.credential).toEqual({
            mode: 'reference',
            key: 'api_key_custom',
            id: 'sec-parked',
            endpoint: 'https://parked-manual.example/v1',
        });
        expect(parkedPayload.custom_url).toBe('https://parked-manual.example/v1');
        expect(parkedPayload.model).toBe('parked-model');
    });
});
