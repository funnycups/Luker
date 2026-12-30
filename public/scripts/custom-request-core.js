// SPDX-License-Identifier: AGPL-3.0-or-later

import { ProtocolParseError, createProtocolStreamParser, extractProviderErrorMessage, getSseEventName, isParsedTurnEmpty, parseCompatChatCompletionResponse, resolveWireProtocol } from './lib/protocol-parser/index.js';
import { reconcileGeminiStickyToggles } from './lib/capabilities/index.js';
import {
    API_URL_SETTING_FIELDS,
    CHAT_PROVIDER_CONNECTION_SETTING_KEYS,
} from './lib/connection-field-registry.js';
import { applyChatGPTPlanRequestIsolation } from './lib/chatgpt-plan.js';
import {
    resolveLegacyCustomConnection as defaultResolveLegacyCustomConnection,
    settingsForCustomRequest as defaultSettingsForCustomRequest,
} from './custom-providers.js';
import { unescapeMacroBracesInRequestData } from './macros/util/escape.js';
import EventSourceStream from './lib/event-source-stream.js';
import {
    resolveCustomRequestLeaseOptions,
    runWithRequestActivityLease,
    wrapStreamFactoryWithActivityLease,
} from './lib/request-activity-lease.js';
import { PlainTextFunctionCallStreamDetector } from './lib/function-call-runtime.js';
import {
    bindLukerResponseMeta,
    getLukerResponseMeta as defaultGetLukerResponseMeta,
    onLukerResponseMeta as defaultOnLukerResponseMeta,
} from './ws-delivery.js';

function validatePlainTextFunctionCallMeta(ptMeta) {
    if (!ptMeta?.enabled || ptMeta.status === 'pending') {
        throw new Error('Plain-text function call evaluation metadata was missing or incomplete.');
    }
    if (ptMeta.status === 'aborted') {
        throw (typeof DOMException === 'function'
            ? new DOMException(ptMeta.error || 'Aborted', 'AbortError')
            : Object.assign(new Error(ptMeta.error || 'Aborted'), { name: 'AbortError' }));
    }
    if (ptMeta.status === 'parse_failed' || ptMeta.status === 'network_error') {
        throw new Error(ptMeta.error || 'Plain-text function call parsing failed.');
    }
    return ptMeta;
}

function createCorrelationRequestId() {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    return `luker-cc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function throwIfChatCompletionJsonError(response, json) {
    const isPlainObj = Boolean(json && typeof json === 'object' && !Array.isArray(json));
    const hasKnownSuccessEnvelope = isPlainObj && (
        Array.isArray(json.choices)
        || Array.isArray(json.candidates)
        || Array.isArray(json.content)
        || Array.isArray(json.output)
        || Boolean(json.message && typeof json.message === 'object')
    );
    const allowEnvelopeErrorFields = !response.ok || !hasKnownSuccessEnvelope;
    const topLevelError = isPlainObj && json.error ? json.error : null;
    const arrayError = Array.isArray(json) && json[0]?.error ? json[0].error : null;
    const quotaError = isPlainObj && json.quota_error ? json.quota_error : null;
    const moderationError = isPlainObj && allowEnvelopeErrorFields && json.moderation ? json.moderation : null;
    const rawDetail = isPlainObj && allowEnvelopeErrorFields ? json.detail : null;
    const detailError = typeof rawDetail === 'string'
        ? (rawDetail.trim().length > 0 ? rawDetail : null)
        : (rawDetail || null);
    const nativeMessageError = isPlainObj
        && allowEnvelopeErrorFields
        && typeof json.message === 'string' && json.message.trim().length > 0;
    if (!response.ok || topLevelError || arrayError || quotaError || moderationError || detailError || nativeMessageError) {
        const errObj = topLevelError || arrayError || moderationError || detailError;
        let errMsg;
        if (errObj) {
            errMsg = extractProviderErrorMessage(errObj);
        } else if (quotaError) {
            errMsg = typeof quotaError === 'boolean' ? 'Quota error' : extractProviderErrorMessage(quotaError);
        } else if (nativeMessageError) {
            errMsg = json.message;
        } else {
            errMsg = 'Response not OK';
        }
        const err = /** @type {any} */ (new Error(String(errMsg || 'Response not OK')));
        if (!response.ok) {
            err.status = response.status;
            err.retryAfter = response.headers?.get?.('Retry-After') || null;
            if (isPlainObj && (json.non_retryable === true
                || json.error?.non_retryable === true
                || json.error?.type === 'capability_conflict')) {
                err.nonRetryable = true;
            }
        } else {
            err.skipRetry = true;
        }
        throw err;
    }
}

export function createCompletionServices({
    getPresetManager,
    extractJsonFromData,
    extractMessageFromData,
    getGenerateUrl,
    getRequestHeaders,
    getName1,
    getName2,
    getTextGenServer,
    createTextGenGenerationData,
    getTextGenSettingNames,
    getTextGenSettings,
    extractReasoningFromData,
    formatInstructModeChat,
    formatInstructModePrompt,
    getInstructStoppingSequences,
    tryParseStreamingError,
    createGenerationParameters,
    isOpenAIConnectionPresetField,
    getOpenAISettingsToUpdate,
    getOpenAISettings,
    applyOpenAITokenLimit = null,
    settingsForCustomRequest = defaultSettingsForCustomRequest,
    resolveLegacyCustomConnection = defaultResolveLegacyCustomConnection,
    substituteParams = (value) => value,
    flushPendingSettingsSave = null,
    getLukerResponseMeta = defaultGetLukerResponseMeta,
    onLukerResponseMeta = defaultOnLukerResponseMeta,
}) {
    const applyCustomParamMacroSubstitution = (target) => {
        if (!target || typeof target !== 'object') {
            return target;
        }
        for (const field of ['custom_include_body', 'custom_exclude_body', 'custom_include_headers']) {
            if (Object.hasOwn(target, field) && typeof target[field] === 'string' && target[field]) {
                target[field] = substituteParams(target[field]);
            }
        }
        return target;
    };
    async function openSseStreamWithLease(url, sanitizedData, signal, leaseOptions, { allowJsonFallback = false, extraHeaders = null, correlationRequestId = '' } = {}) {
        return await runWithRequestActivityLease(leaseOptions, async () => {
            const response = await fetch(url, {
                method: 'POST',
                headers: extraHeaders ? { ...getRequestHeaders(), ...extraHeaders } : getRequestHeaders(),
                cache: 'no-cache',
                body: JSON.stringify(sanitizedData),
                signal: signal ?? new AbortController().signal,
            });
            if (correlationRequestId) {
                bindLukerResponseMeta(response, correlationRequestId);
            }

            if (!response.ok) {
                const text = await response.text();
                tryParseStreamingError(response, text, { quiet: true });

                const err = /** @type {any} */ (new Error(`Got response status ${response.status}`));
                err.status = response.status;
                err.retryAfter = response.headers?.get?.('Retry-After') || null;
                throw err;
            }

            const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
            if (allowJsonFallback && contentType.includes('application/json')) {
                return { response, reader: null, eventStream: null, isJsonFallback: true };
            }

            const eventStream = new EventSourceStream();
            response.body.pipeThrough(eventStream);
            return { response, reader: eventStream.readable.getReader(), eventStream, isJsonFallback: false };
        });
    }

    class TextCompletionService {
        static TYPE = 'textgenerationwebui';

        static createRequestData({ stream = false, prompt, max_tokens, model, api_type, api_server, temperature, min_p, ...props }) {
            const payload = {
                stream,
                prompt,
                max_tokens,
                max_new_tokens: max_tokens,
                model,
                api_type,
                api_server: api_server ?? getTextGenServer(api_type),
                temperature,
                min_p,
                ...props,
            };

            Object.keys(payload).forEach(key => {
                if (payload[key] === undefined) {
                    delete payload[key];
                }
            });

            return payload.responses_auth === 'chatgpt' ? applyChatGPTPlanRequestIsolation(payload) : payload;
        }

        static async sendRequest(data, extractData = true, signal = null, requestOptions = {}) {
            const sanitizedData = unescapeMacroBracesInRequestData(data);
            if (sanitizedData?.api_server) {
                await flushPendingSettingsSave?.();
            }
            const leaseOptions = resolveCustomRequestLeaseOptions(requestOptions);
            if (!data.stream) {
                return await runWithRequestActivityLease(leaseOptions, async () => {
                    const response = await fetch(getGenerateUrl(this.TYPE), {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        cache: 'no-cache',
                        body: JSON.stringify(sanitizedData),
                        signal: signal ?? new AbortController().signal,
                    });

                    const json = await response.json();
                    if (!response.ok || json.error) {
                        const err = /** @type {any} */ (new Error(String(json.error?.message || 'Response not OK')));
                        if (!response.ok) {
                            err.status = response.status;
                            err.retryAfter = response.headers?.get?.('Retry-After') || null;
                        } else {
                            err.skipRetry = true;
                        }
                        throw err;
                    }

                    if (!extractData) {
                        return json;
                    }

                    return {
                        content: extractMessageFromData(json, this.TYPE),
                        reasoning: extractReasoningFromData(json, {
                            mainApi: this.TYPE,
                            textGenType: data.api_type,
                            ignoreShowThoughts: true,
                        }),
                    };
                });
            }

            const { response, reader } = await openSseStreamWithLease('/api/backends/text-completions/generate', sanitizedData, signal, leaseOptions);
            return wrapStreamFactoryWithActivityLease(leaseOptions, async function* streamData() {
                let text = '';
                const swipes = [];
                const state = { reasoning: '', finishReason: null };
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) return;
                    if (value.data === '[DONE]') return;

                    tryParseStreamingError(response, value.data, { quiet: true });

                    let parsed = JSON.parse(value.data);

                    if (parsed?.choices?.[0]?.index > 0) {
                        const swipeIndex = parsed.choices[0].index - 1;
                        swipes[swipeIndex] = (swipes[swipeIndex] || '') + parsed.choices[0].text;
                    } else {
                        const newText = parsed?.choices?.[0]?.text || parsed?.content || '';
                        text += newText;
                        state.reasoning += parsed?.choices?.[0]?.reasoning ?? '';
                    }

                    const rawFinish = parsed?.choices?.[0]?.finish_reason ?? null;
                    if (rawFinish) {
                        state.finishReason = String(rawFinish);
                    }

                    yield { text, swipes, state };
                }
            });
        }

        static constructPrompt(prompt, instructPreset, instructSettings) {
            if (typeof instructPreset === 'string') {
                const instructPresetManager = getPresetManager('instruct');
                instructPreset = instructPresetManager?.getCompletionPresetByName(instructPreset);
            }

            instructPreset = structuredClone(instructPreset);
            if (instructSettings) {
                Object.assign(instructPreset, instructSettings);
            }

            if (typeof instructPreset === 'string') {
                return;
            }

            const name1 = getName1();
            const name2 = getName2();
            const formattedMessages = [];
            const prefillActive = prompt.length > 0 ? prompt[prompt.length - 1].role === 'assistant' : false;
            for (const message of prompt) {
                let messageContent = message.content;
                if (!message.ignoreInstruct) {
                    const isLastMessage = message === prompt[prompt.length - 1];

                    if (!isLastMessage || !prefillActive) {
                        messageContent = formatInstructModeChat(
                            message.name ?? message.role,
                            message.content,
                            message.role === 'user',
                            message.role === 'system',
                            undefined,
                            name1,
                            name2,
                            undefined,
                            instructPreset,
                        );
                    }

                    if (isLastMessage) {
                        let last_line = formatInstructModePrompt(
                            'assistant',
                            false,
                            prefillActive ? message.content : undefined,
                            name1,
                            name2,
                            true,
                            false,
                            instructPreset,
                        );

                        if (prefillActive) {
                            if (last_line.endsWith('\n') && !message.content.endsWith('\n')) {
                                last_line = last_line.slice(0, -1);
                            }
                            messageContent = last_line;
                        } else {
                            messageContent += last_line;
                        }
                    }
                }
                formattedMessages.push(messageContent);
            }
            return formattedMessages.join('');
        }

        static async processRequest(requestData, options = {}, extractData = true, signal = null) {
            const { presetName, instructName, instructSettings, activity } = options || {};

            requestData = this.createRequestData(requestData);

            let instructPreset;
            const prompt = requestData.prompt;
            if (Array.isArray(prompt)) {
                if (instructName) {
                    const instructPresetManager = getPresetManager('instruct');
                    await instructPresetManager?.ensurePresetHydrated?.(instructName, { signal });
                    instructPreset = instructPresetManager?.getCompletionPresetByName(instructName);
                    if (instructPreset) {
                        requestData.prompt = this.constructPrompt(prompt, instructPreset, instructSettings);
                        const stoppingStrings = getInstructStoppingSequences({ customInstruct: instructPreset, useStopStrings: false });
                        requestData.stop = stoppingStrings;
                        requestData.stopping_strings = stoppingStrings;
                    } else {
                        console.warn(`Instruct preset "${instructName}" not found, using basic formatting`);
                        requestData.prompt = prompt.map(x => x.content).join('\n\n');
                    }
                } else {
                    requestData.prompt = prompt.map(x => x.content).join('\n\n');
                }
            } else if (typeof prompt === 'string') {
                requestData.prompt = prompt;
            }

            if (presetName) {
                const presetManager = getPresetManager(this.TYPE);
                if (presetManager) {
                    await presetManager.ensurePresetHydrated?.(presetName, { signal });
                    const preset = presetManager.getCompletionPresetByName(presetName);
                    if (preset) {
                        requestData = this.presetToGeneratePayload(preset, {}, requestData);
                    } else {
                        console.warn(`Preset "${presetName}" not found, continuing with default settings`);
                    }
                } else {
                    console.warn('Preset manager not found, continuing with default settings');
                }
            }

            const response = await this.sendRequest(requestData, extractData, signal, { activity });

            if (!requestData.stream && extractData) {
                const extractedData = response;
                let message = extractedData.content;

                message = message.replace(/[^\S\r\n]+$/gm, '');

                if (requestData.stopping_strings) {
                    for (const stoppingString of requestData.stopping_strings) {
                        if (stoppingString.length) {
                            for (let j = stoppingString.length; j > 0; j--) {
                                if (message.slice(-j) === stoppingString.slice(0, j)) {
                                    message = message.slice(0, -j);
                                    break;
                                }
                            }
                        }
                    }
                }

                if (instructPreset) {
                    [
                        instructPreset.stop_sequence,
                        instructPreset.input_sequence,
                    ].forEach(sequence => {
                        if (sequence?.trim()) {
                            const index = message.indexOf(sequence);
                            if (index !== -1) {
                                message = message.substring(0, index);
                            }
                        }
                    });

                    [
                        instructPreset.output_sequence,
                        instructPreset.last_output_sequence,
                    ].forEach(sequences => {
                        if (sequences) {
                            sequences.split('\n')
                                .filter(line => line.trim() !== '')
                                .forEach(line => {
                                    message = message.replaceAll(line, '');
                                });
                        }
                    });
                }

                extractedData.content = message;
            }

            return response;
        }

        static presetToGeneratePayload(preset, overridePreset = {}, overridePayload = {}) {
            if (!preset || typeof preset !== 'object') {
                throw new Error('Invalid preset: must be an object');
            }

            preset = { ...preset, ...overridePreset };

            const setting_names = getTextGenSettingNames();
            const settings = structuredClone(getTextGenSettings());
            for (const [key, value] of Object.entries(preset)) {
                if (!setting_names.includes(key)) continue;
                settings[key] = value;
            }

            const payload = createTextGenGenerationData(settings, overridePayload.model, overridePayload.prompt, preset.genamt);
            return this.createRequestData({ ...payload, ...overridePayload });
        }
    }

    class ChatCompletionService {
        static TYPE = 'openai';

        static createRequestData({ stream = false, messages, model, chat_completion_source, max_tokens, temperature, custom_url, reverse_proxy, proxy_password, custom_prompt_post_processing, ...props }) {
            const payload = {
                stream,
                messages,
                model,
                chat_completion_source,
                max_tokens,
                temperature,
                custom_url,
                reverse_proxy,
                proxy_password,
                custom_prompt_post_processing,
                use_sysprompt: true,
                ...props,
            };

            Object.keys(payload).forEach(key => {
                if (payload[key] === undefined) {
                    delete payload[key];
                }
            });

            return payload.responses_auth === 'chatgpt' ? applyChatGPTPlanRequestIsolation(payload) : payload;
        }

        static async sendRequest(data, extractData = true, signal = null, requestOptions = {}) {
            const sanitizedData = unescapeMacroBracesInRequestData(data);
            const leaseOptions = resolveCustomRequestLeaseOptions(requestOptions);
            const plainTextActive = Boolean(sanitizedData?.luker_plain_text_tools && typeof sanitizedData.luker_plain_text_tools === 'object');
            const existingJobId = String(sanitizedData?.luker_generation?.job_id || '').trim();
            const correlationRequestId = plainTextActive
                ? (existingJobId || createCorrelationRequestId())
                : existingJobId;
            const outboundData = (plainTextActive && !existingJobId)
                ? {
                    ...sanitizedData,
                    luker_generation: {
                        ...(sanitizedData?.luker_generation || {}),
                        job_id: correlationRequestId,
                    },
                }
                : sanitizedData;
            const extraHeaders = correlationRequestId ? { 'x-luker-request-id': correlationRequestId } : null;

            if (outboundData?.custom_url || outboundData?.base_url || outboundData?.azure_base_url || outboundData?.responses_url) {
                await flushPendingSettingsSave?.();
            }

            if (!data.stream) {
                return await runWithRequestActivityLease(leaseOptions, async () => {
                    const response = await fetch('/api/backends/chat-completions/generate', {
                        method: 'POST',
                        headers: extraHeaders ? { ...getRequestHeaders(), ...extraHeaders } : getRequestHeaders(),
                        cache: 'no-cache',
                        body: JSON.stringify(outboundData),
                        signal: signal ?? new AbortController().signal,
                    });
                    if (correlationRequestId) {
                        bindLukerResponseMeta(response, correlationRequestId);
                    }

                    const json = await response.json();
                    throwIfChatCompletionJsonError(response, json);

                    const ptMeta = plainTextActive
                        ? validatePlainTextFunctionCallMeta(
                            getLukerResponseMeta(response, correlationRequestId)?.plain_text_function_call || null,
                        )
                        : null;

                    if (!extractData) {
                        if (ptMeta && (ptMeta.status === 'parsed' || (ptMeta.replacedTurn && typeof ptMeta.replacedTurn === 'object'))) {
                            const firstChoice = Array.isArray(json?.choices) ? json.choices[0] : null;
                            if (firstChoice && typeof firstChoice === 'object') {
                                if (!firstChoice.message || typeof firstChoice.message !== 'object') {
                                    firstChoice.message = { role: 'assistant', content: '' };
                                }
                                firstChoice.message.content = ptMeta.displayText ?? '';
                                if (ptMeta.status === 'parsed') {
                                    firstChoice.message.tool_calls = Array.isArray(ptMeta.toolCalls) ? ptMeta.toolCalls : [];
                                    firstChoice.finish_reason = 'tool_calls';
                                } else {
                                    delete firstChoice.message.tool_calls;
                                }
                                if (ptMeta.replacedTurn && typeof ptMeta.replacedTurn.reasoning === 'string') {
                                    firstChoice.message.reasoning_content = ptMeta.replacedTurn.reasoning;
                                }
                            }
                        }
                        return json;
                    }

                    const protocol = resolveWireProtocol(data.chat_completion_source);
                    let result;
                    if (protocol) {
                        const turn = parseCompatChatCompletionResponse(protocol, json);
                        result = {
                            content: turn.text,
                            reasoning: turn.reasoning,
                        };
                    } else {
                        result = {
                            content: extractMessageFromData(json, this.TYPE),
                            reasoning: extractReasoningFromData(json, {
                                mainApi: this.TYPE,
                                chatCompletionSource: data.chat_completion_source,
                                ignoreShowThoughts: true,
                            }),
                        };
                    }
                    if (ptMeta) {
                        if (ptMeta.status === 'parsed') {
                            result.content = ptMeta.displayText ?? '';
                            result.toolCalls = Array.isArray(ptMeta.toolCalls) ? ptMeta.toolCalls : [];
                        } else if (typeof ptMeta.displayText === 'string') {
                            result.content = ptMeta.displayText;
                        }
                        if (ptMeta.replacedTurn && typeof ptMeta.replacedTurn.reasoning === 'string') {
                            result.reasoning = ptMeta.replacedTurn.reasoning;
                        }
                    }
                    if (data.json_schema) {
                        result.content = JSON.parse(
                            extractJsonFromData(json, { mainApi: this.TYPE, chatCompletionSource: data.chat_completion_source }),
                        );
                    }
                    return result;
                });
            }

            const { response, reader, eventStream, isJsonFallback } = await openSseStreamWithLease(
                '/api/backends/chat-completions/generate',
                outboundData,
                signal,
                leaseOptions,
                { allowJsonFallback: true, extraHeaders, correlationRequestId },
            );
            if (isJsonFallback) {
                const source = data.chat_completion_source || 'openai';
                return wrapStreamFactoryWithActivityLease(leaseOptions, async function* streamJsonFallback() {
                    const json = await response.json();
                    throwIfChatCompletionJsonError(response, json);
                    const ptMeta = plainTextActive
                        ? validatePlainTextFunctionCallMeta(
                            getLukerResponseMeta(response, correlationRequestId)?.plain_text_function_call || null,
                        )
                        : null;
                    const protocol = resolveWireProtocol(source);
                    const turn = protocol
                        ? parseCompatChatCompletionResponse(protocol, json)
                        : { text: extractMessageFromData(json, ChatCompletionService.TYPE), reasoning: '', images: [], swipes: [], signature: '', finishReason: null };
                    const toolSignatures = {};
                    if (Array.isArray(turn.reasoningDetails)) {
                        for (const detail of turn.reasoningDetails) {
                            if (detail?.type === 'reasoning.encrypted'
                                && typeof detail.data === 'string' && detail.data
                                && typeof detail.id === 'string' && /^(tool_|call_)/.test(detail.id)) {
                                toolSignatures[detail.id] = detail.data;
                            }
                        }
                    }
                    if (Array.isArray(turn.toolCalls)) {
                        for (const tc of turn.toolCalls) {
                            if (typeof tc?.id === 'string' && tc.id && typeof tc?.signature === 'string' && tc.signature) {
                                toolSignatures[tc.id] = tc.signature;
                            }
                        }
                    }
                    const finalText = ptMeta
                        ? (ptMeta.status === 'parsed'
                            ? (ptMeta.displayText ?? '')
                            : (typeof ptMeta.displayText === 'string' ? ptMeta.displayText : (turn.text ?? '')))
                        : (turn.text ?? '');
                    const finalReasoning = (ptMeta?.replacedTurn && typeof ptMeta.replacedTurn.reasoning === 'string')
                        ? ptMeta.replacedTurn.reasoning
                        : (turn.reasoning ?? '');
                    const finalFinishReason = ptMeta?.status === 'parsed'
                        ? 'tool_calls'
                        : (turn.finishReason ?? null);
                    const finalToolCalls = ptMeta?.status === 'parsed'
                        ? (Array.isArray(ptMeta.toolCalls) ? ptMeta.toolCalls : [])
                        : undefined;
                    yield {
                        text: finalText,
                        swipes: Array.isArray(turn.swipes) ? turn.swipes : [],
                        ...(finalToolCalls !== undefined ? { toolCalls: finalToolCalls } : {}),
                        state: {
                            reasoning: finalReasoning,
                            images: Array.isArray(turn.images) ? turn.images : [],
                            signature: turn.signature || '',
                            toolSignatures,
                            finishReason: finalFinishReason,
                        },
                    };
                });
            }
            let streamParser;
            try {
                streamParser = createProtocolStreamParser(data.chat_completion_source || 'openai');
            } catch (err) {
                try { await reader.cancel(); } catch { /* ignore cancel failure */ }
                try { reader.releaseLock(); } catch { /* already released */ }
                throw err;
            }
            return wrapStreamFactoryWithActivityLease(leaseOptions, async function* streamData() {
                let text = '';
                const swipes = [];
                let toolCalls;
                const state = { reasoning: '', images: [], signature: '', toolSignatures: {}, finishReason: null };
                let streamDisplayMask = null;
                let latestPlainTextMeta = plainTextActive
                    ? (getLukerResponseMeta(response, correlationRequestId)?.plain_text_function_call || null)
                    : null;
                const ensureDisplayMask = (ptMeta) => {
                    if (ptMeta && typeof ptMeta === 'object') {
                        latestPlainTextMeta = ptMeta;
                        if (!streamDisplayMask && typeof ptMeta.triggerSignal === 'string' && ptMeta.triggerSignal) {
                            streamDisplayMask = new PlainTextFunctionCallStreamDetector({
                                triggerSignal: ptMeta.triggerSignal,
                            });
                        }
                    }
                };
                if (plainTextActive) {
                    ensureDisplayMask(latestPlainTextMeta);
                }
                const unsubscribePlainTextMeta = plainTextActive
                    ? onLukerResponseMeta(response, (meta) => {
                        if (meta?.plain_text_function_call) {
                            ensureDisplayMask(meta.plain_text_function_call);
                        }
                    }, correlationRequestId)
                    : () => {};

                const syncToolSignatures = (turn) => {
                    if (!turn || typeof turn !== 'object') return false;
                    let changed = false;
                    if (Array.isArray(turn.reasoningDetails)) {
                        for (const detail of turn.reasoningDetails) {
                            if (detail?.type === 'reasoning.encrypted'
                                && typeof detail.data === 'string' && detail.data
                                && typeof detail.id === 'string' && /^(tool_|call_)/.test(detail.id)
                                && state.toolSignatures[detail.id] !== detail.data) {
                                state.toolSignatures[detail.id] = detail.data;
                                changed = true;
                            }
                        }
                    }
                    if (Array.isArray(turn.toolCalls)) {
                        for (const tc of turn.toolCalls) {
                            if (typeof tc?.id === 'string' && tc.id
                                && typeof tc?.signature === 'string' && tc.signature
                                && state.toolSignatures[tc.id] !== tc.signature) {
                                state.toolSignatures[tc.id] = tc.signature;
                                changed = true;
                            }
                        }
                    }
                    return changed;
                };
                let sawDirectText = false;
                let sawAnyFrame = false;
                let finishedNormally = false;
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) {
                            if (!signal?.aborted) {
                                const invalidSse = eventStream?.getInvalidDiagnostic?.();
                                if (!sawAnyFrame && invalidSse) {
                                    throw new ProtocolParseError({
                                        protocol: streamParser.protocol,
                                        stage: 'sse',
                                        location: 'stream',
                                        message: 'Expected text/event-stream SSE frames, received non-SSE response body.',
                                        rawDiagnostic: invalidSse,
                                    });
                                }
                                let finalTurn;
                                try {
                                    finalTurn = streamParser.finish();
                                } catch (err) {
                                    if (err instanceof ProtocolParseError && err.stage === 'eof') {
                                        const snap = streamParser.getSnapshot();
                                        if (!isParsedTurnEmpty(snap) || text.length > 0) {
                                            console.warn('[custom-request] Stream closed without terminal marker; preserving received output:', err.message);
                                            finalTurn = snap;
                                        } else {
                                            throw err;
                                        }
                                    } else {
                                        throw err;
                                    }
                                }
                                const prevText = text;
                                const prevSig = state.signature;
                                const prevFinish = state.finishReason;
                                const prevReasoning = state.reasoning;
                                state.signature = finalTurn.signature || state.signature;
                                state.finishReason = finalTurn.finishReason;
                                const sigsChanged = syncToolSignatures(finalTurn);

                                let plainTextChanged = false;
                                if (plainTextActive) {
                                    const ptMeta = validatePlainTextFunctionCallMeta(
                                        getLukerResponseMeta(response, correlationRequestId)?.plain_text_function_call || latestPlainTextMeta,
                                    );
                                    if (ptMeta.status === 'parsed') {
                                        text = ptMeta.displayText ?? '';
                                        toolCalls = Array.isArray(ptMeta.toolCalls) ? ptMeta.toolCalls : [];
                                        state.finishReason = 'tool_calls';
                                        if (ptMeta.replacedTurn && typeof ptMeta.replacedTurn.reasoning === 'string') {
                                            state.reasoning = ptMeta.replacedTurn.reasoning;
                                        }
                                        plainTextChanged = true;
                                    } else {
                                        if (streamDisplayMask && !ptMeta.replacedTurn) {
                                            const tail = streamDisplayMask.finalize();
                                            if (tail.displayDelta) {
                                                text += tail.displayDelta;
                                                plainTextChanged = true;
                                            }
                                        }
                                        if (typeof ptMeta.displayText === 'string' && ptMeta.displayText !== text) {
                                            text = ptMeta.displayText;
                                            plainTextChanged = true;
                                        }
                                        if (ptMeta.replacedTurn && typeof ptMeta.replacedTurn.reasoning === 'string' && ptMeta.replacedTurn.reasoning !== state.reasoning) {
                                            state.reasoning = ptMeta.replacedTurn.reasoning;
                                            plainTextChanged = true;
                                        }
                                    }
                                }

                                if (plainTextChanged || text !== prevText || state.reasoning !== prevReasoning || state.signature !== prevSig || state.finishReason !== prevFinish || sigsChanged) {
                                    yield {
                                        text,
                                        swipes,
                                        ...(toolCalls !== undefined ? { toolCalls } : {}),
                                        state,
                                    };
                                }
                            }
                            finishedNormally = true;
                            return;
                        }
                        sawAnyFrame = true;
                        const rawData = value.data;
                        if (rawData === '[DONE]') {
                            streamParser.feedFrame('[DONE]');
                            continue;
                        }
                        tryParseStreamingError(response, rawData, { quiet: true });
                        const frame = streamParser.feedFrame(rawData, getSseEventName(value));
                        let visibleDelta = '';
                        if (frame.textDelta) {
                            sawDirectText = true;
                            visibleDelta = frame.textDelta;
                        } else if (!sawDirectText && frame.refusalDelta) {
                            visibleDelta = frame.refusalDelta;
                        }
                        if (visibleDelta) {
                            if (plainTextActive && streamDisplayMask) {
                                const masked = streamDisplayMask.feed(visibleDelta);
                                if (masked.displayDelta) {
                                    text += masked.displayDelta;
                                }
                            } else {
                                text += visibleDelta;
                            }
                        }
                        if (frame.choiceTextDeltas) {
                            for (const [choiceIdxKey, deltaStr] of Object.entries(frame.choiceTextDeltas)) {
                                const swipeIdx = Number(choiceIdxKey) - 1;
                                if (swipeIdx >= 0 && deltaStr) {
                                    swipes[swipeIdx] = (swipes[swipeIdx] || '') + deltaStr;
                                }
                            }
                        }
                        if (frame.reasoningDelta) {
                            state.reasoning += frame.reasoningDelta;
                        }
                        if (Array.isArray(frame.imagesDelta) && frame.imagesDelta.length > 0) {
                            state.images.push(...frame.imagesDelta);
                        }
                        if (frame.hasMetadataUpdate) {
                            const snap = streamParser.getSnapshot();
                            state.signature = snap.signature || '';
                            state.finishReason = snap.finishReason;
                            syncToolSignatures(snap);
                        }

                        yield { text, swipes: swipes, state };
                    }
                } finally {
                    unsubscribePlainTextMeta();
                    if (!finishedNormally) {
                        try { await reader.cancel(); } catch { /* ignore cancel failure */ }
                    }
                    try { reader.releaseLock(); } catch { /* already released */ }
                }
            });
        }

        static async processRequest(requestData, options = {}, extractData = true, signal = null) {
            const { presetName, customConnection, activity } = options || {};
            requestData = this.createRequestData(requestData);

            let hasSettings = false;
            if (presetName || customConnection) {
                const presetManager = getPresetManager(this.TYPE);
                if (presetManager) {
                    if (presetName) {
                        await presetManager.ensurePresetHydrated?.(presetName, { signal });
                    }
                    const preset = (presetName ? presetManager.getCompletionPresetByName(presetName) : {}) ?? (customConnection ? {} : undefined);
                    if (preset) {
                        requestData = await this.presetToGeneratePayload(preset, {}, requestData, customConnection);
                        hasSettings = true;
                    } else {
                        console.warn(`Preset "${presetName}" not found, continuing with default settings`);
                    }
                } else {
                    if (customConnection) {
                        requestData = await this.presetToGeneratePayload({}, {}, requestData, customConnection);
                        hasSettings = true;
                    }
                    console.warn('Preset manager not found, continuing with default settings');
                }
            }

            if (!hasSettings) {
                applyCustomParamMacroSubstitution(requestData);
                applyOpenAITokenLimit?.(requestData, getOpenAISettings(), requestData.max_completion_tokens ?? requestData.max_tokens);
            }

            return await this.sendRequest(requestData, extractData, signal, { activity });
        }

        static async presetToGeneratePayload(preset, overridePreset = {}, overridePayload = {}, customConnection = undefined) {
            if (!preset || typeof preset !== 'object') {
                throw new Error('Invalid preset: must be an object');
            }

            preset = { ...preset, ...overridePreset };
            preset.bias_preset_selected = preset.bias_presets !== undefined ? preset.bias_preset_selected : undefined;

            const oai_settings = getOpenAISettings();
            const settingsToUpdate = getOpenAISettingsToUpdate();
            let settings = structuredClone(oai_settings);
            for (const [key, value] of Object.entries(preset)) {
                const settingToUpdate = settingsToUpdate[key];
                if (!settingToUpdate) continue;
                if (isOpenAIConnectionPresetField(key)) continue;
                settings[settingToUpdate[1]] = value;
            }

            const effectiveOverridePayload = { ...overridePayload };
            const targetSource = String(effectiveOverridePayload.chat_completion_source || '').trim();
            const mainSource = String(oai_settings?.chat_completion_source || '').trim();
            const effectiveTargetSource = targetSource || mainSource;
            const hasExplicitCustomProviderState = Object.hasOwn(overridePayload, 'custom_provider_state');
            const hasExplicitCustomUrl = Object.hasOwn(overridePayload, 'custom_url')
                && overridePayload.custom_url !== undefined;
            const hasExplicitCustomCredentialOverride = hasExplicitCustomUrl
                || Object.hasOwn(overridePayload, 'secret_id')
                || Object.hasOwn(overridePayload, 'secret-id')
                || Object.hasOwn(overridePayload, 'secretId');
            const isCrossSourceOverride = Boolean(targetSource && targetSource !== mainSource);
            const hasIsolatedConnectionOverride = Boolean(
                Object.hasOwn(effectiveOverridePayload, 'base_url')
                || Object.hasOwn(effectiveOverridePayload, 'reverse_proxy')
                || Object.hasOwn(effectiveOverridePayload, 'proxy_password')
                || Object.hasOwn(effectiveOverridePayload, 'secret_id')
                || Object.hasOwn(effectiveOverridePayload, 'strict_secret_id')
                || Object.hasOwn(effectiveOverridePayload, 'custom_include_headers'),
            );
            const isolateConnectionFields = isCrossSourceOverride || hasIsolatedConnectionOverride;

            if (isolateConnectionFields) {
                settings.base_url = '';
                settings.reverse_proxy = '';
                settings.proxy_password = '';
                delete settings.secret_id;
                settings.custom_include_headers = '';
                delete settings.additional_parameters;

                if (Object.hasOwn(effectiveOverridePayload, 'base_url') && effectiveOverridePayload.base_url !== undefined) {
                    settings.base_url = String(effectiveOverridePayload.base_url ?? '');
                }
                if (Object.hasOwn(effectiveOverridePayload, 'reverse_proxy') && effectiveOverridePayload.reverse_proxy !== undefined) {
                    settings.reverse_proxy = String(effectiveOverridePayload.reverse_proxy ?? '');
                }
                if (Object.hasOwn(effectiveOverridePayload, 'proxy_password') && effectiveOverridePayload.proxy_password !== undefined) {
                    settings.proxy_password = String(effectiveOverridePayload.proxy_password ?? '');
                }
                if (Object.hasOwn(effectiveOverridePayload, 'secret_id')) {
                    const trimmedSecretId = String(effectiveOverridePayload.secret_id ?? '').trim();
                    if (trimmedSecretId) {
                        settings.secret_id = trimmedSecretId;
                    } else {
                        delete settings.secret_id;
                    }
                }
                if (Object.hasOwn(effectiveOverridePayload, 'custom_include_headers') && effectiveOverridePayload.custom_include_headers !== undefined) {
                    settings.custom_include_headers = String(effectiveOverridePayload.custom_include_headers ?? '');
                }
            }

            for (const field of [...API_URL_SETTING_FIELDS, ...CHAT_PROVIDER_CONNECTION_SETTING_KEYS]) {
                if (Object.hasOwn(effectiveOverridePayload, field) && effectiveOverridePayload[field] !== undefined) {
                    settings[field] = effectiveOverridePayload[field];
                } else if (!isCrossSourceOverride) {
                    if (customConnection && field === 'custom_url') continue;
                    effectiveOverridePayload[field] = settings[field] ?? oai_settings[field];
                }
            }
            for (const field of ['custom_include_body', 'custom_exclude_body', 'custom_include_headers']) {
                if (Object.hasOwn(effectiveOverridePayload, field) && effectiveOverridePayload[field] !== undefined) {
                    settings[field] = effectiveOverridePayload[field];
                }
            }
            if (customConnection && typeof settingsForCustomRequest === 'function') {
                settings = settingsForCustomRequest(settings, customConnection, effectiveOverridePayload);
                for (const field of ['custom_url', 'custom_include_headers', 'custom_include_body', 'custom_exclude_body', 'custom_prompt_post_processing', 'custom_auth', 'secret_id']) {
                    delete effectiveOverridePayload[field];
                }
                effectiveOverridePayload.model = settings.custom_model;
                effectiveOverridePayload.chat_completion_source = 'custom';
            } else {
                if (effectiveOverridePayload.chat_completion_source) {
                    settings.chat_completion_source = effectiveOverridePayload.chat_completion_source;
                }
                if (effectiveTargetSource !== 'custom') {
                    delete settings.custom_provider_state;
                } else if (hasExplicitCustomProviderState) {
                    if (overridePayload.custom_provider_state && typeof overridePayload.custom_provider_state === 'object') {
                        settings.custom_provider_state = structuredClone(overridePayload.custom_provider_state);
                    } else {
                        delete settings.custom_provider_state;
                    }
                } else if (hasExplicitCustomCredentialOverride) {
                    delete settings.custom_provider_state;
                } else if (
                    mainSource !== 'custom'
                    && oai_settings?.custom_provider_state
                    && !oai_settings.custom_provider_state.active
                ) {
                    if (oai_settings.custom_provider_state.version !== 1) {
                        throw new Error('Unsupported Custom provider state version.');
                    }
                    const parkedSnapshot = typeof resolveLegacyCustomConnection === 'function'
                        ? resolveLegacyCustomConnection(oai_settings, { api: 'custom' })
                        : undefined;
                    if (parkedSnapshot && typeof settingsForCustomRequest === 'function') {
                        settings = settingsForCustomRequest(settings, parkedSnapshot, effectiveOverridePayload);
                        for (const field of ['custom_url', 'custom_include_headers', 'custom_include_body', 'custom_exclude_body', 'custom_prompt_post_processing', 'custom_auth', 'secret_id']) {
                            delete effectiveOverridePayload[field];
                        }
                        effectiveOverridePayload.model = settings.custom_model;
                        effectiveOverridePayload.chat_completion_source = 'custom';
                    } else {
                        delete settings.custom_provider_state;
                    }
                }
            }

            const data = await createGenerationParameters(settings, effectiveOverridePayload.model, 'quiet', effectiveOverridePayload.messages);
            const payload = data.generate_data;

            const merged = this.createRequestData({ ...payload, ...effectiveOverridePayload });
            if (
                merged.additional_parameters
                && typeof merged.additional_parameters === 'object'
                && !Array.isArray(merged.additional_parameters)
                && !['include_body', 'exclude_body', 'include_headers'].some(
                    (k) => typeof merged.additional_parameters[k] === 'string' && merged.additional_parameters[k].trim().length > 0,
                )
            ) {
                delete merged.additional_parameters;
            }
            if (isolateConnectionFields && !customConnection && !String(effectiveOverridePayload.secret_id ?? '').trim()) {
                delete merged.secret_id;
            }
            if (merged.secret_id || merged.reverse_proxy) {
                delete merged.strict_secret_id;
            } else if (effectiveOverridePayload.strict_secret_id === true) {
                merged.strict_secret_id = true;
            }
            // Ensure caller override templates are macro-substituted and never overwrite
            // the substituted values computed by createGenerationParameters.
            for (const field of ['custom_include_body', 'custom_exclude_body', 'custom_include_headers']) {
                if (Object.hasOwn(effectiveOverridePayload, field) && effectiveOverridePayload[field] !== undefined) {
                    merged[field] = typeof payload[field] === 'string'
                        ? payload[field]
                        : substituteParams(String(effectiveOverridePayload[field]));
                }
            }
            applyCustomParamMacroSubstitution(merged);
            applyOpenAITokenLimit?.(merged, settings, effectiveOverridePayload.max_completion_tokens ?? effectiveOverridePayload.max_tokens ?? settings.openai_max_tokens);
            reconcileGeminiStickyToggles(merged, {
                reconcileRequestImages: !Object.hasOwn(effectiveOverridePayload, 'request_images'),
                reconcileWebSearch: !Object.hasOwn(effectiveOverridePayload, 'enable_web_search'),
            });
            // Strip any manual connection fields restored by preset/override merges in plan mode.
            return merged.responses_auth === 'chatgpt' ? applyChatGPTPlanRequestIsolation(merged) : merged;
        }
    }

    return {
        TextCompletionService,
        ChatCompletionService,
    };
}
