// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// OpenAI Responses API chat-completion dispatch. Speaks the /v1/responses
// wire format: chat-completions generate_data is mapped onto a Responses
// request body (instructions/input/tools/reasoning), and the upstream response
// is relayed verbatim for client and inspector parsing through the shared
// protocol parser.
//
// Consumes a DispatchContext (see src/luker-dispatch/context.js) and emits
// head/chunk/end/error events; never touches Express.

import { SECRET_KEYS } from '../../../secrets/manager.js';
import { normalizeProviderBaseUrl } from '../../../util/base-url.js';
import { getPromptNames } from '../../../prompt-converters.js';
import { resolveEffectiveApiKey } from '../../../request-inspector.js';
import { mergeHeadersCaseInsensitive, shouldSuppressSavedSecretForCustomHeaders } from '../../../additional-parameters.js';
import { createDispatchHttpError } from '../../context.js';
import { applyAdditionalParameters, reapplyAdditionalBodyExcludes } from './custom-params.js';
import { resolveOpenAIEffort } from './reasoning-params.js';
import {
    handleProviderDispatchError,
    relayUpstreamResponse,
} from './upstream-relay.js';
import {
    isParamAllowed,
    resolveModelCapabilities,
} from '../../../../public/scripts/lib/provider-capabilities.js';

const DEFAULT_RESPONSES_BASE_URL = 'https://api.openai.com/v1';

/**
 * Stringify an ST message content value (string or content-part array) to
 * plain text. Only text-bearing parts contribute; other part types are
 * skipped here because they are handled structurally elsewhere.
 * @param {any} content
 * @returns {string}
 */
function stringifyMessageContent(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .filter((part) => typeof part?.text === 'string')
        .map((part) => part.text)
        .join('');
}

function hasNonTextContentParts(content) {
    return Array.isArray(content)
        && content.some((part) => part && typeof part === 'object' && part.type !== 'text' && part.type !== 'input_text' && part.type !== 'output_text');
}

function applySpeakerPrefix(content, prefix, extraSkipCheck = null) {
    if (!prefix) return content;
    const formattedPrefix = `${prefix}: `;
    if (typeof content === 'string') {
        return (content.startsWith(formattedPrefix) || extraSkipCheck?.(content))
            ? content
            : `${formattedPrefix}${content}`;
    }
    if (Array.isArray(content)) {
        const cloned = content.map(part => (part && typeof part === 'object' ? { ...part } : part));
        const firstText = cloned.find(
            part => part && typeof part === 'object'
                && (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text')
                && typeof part.text === 'string',
        );
        if (firstText) {
            if (!firstText.text.startsWith(formattedPrefix) && !extraSkipCheck?.(firstText.text)) {
                firstText.text = `${formattedPrefix}${firstText.text}`;
            }
        } else {
            cloned.unshift({ type: 'text', text: `${prefix}:` });
        }
        return cloned;
    }
    return content;
}

function resolveMessageSpeakerPrefix(message, names) {
    const rawName = typeof message?.name === 'string' ? message.name.trim() : '';
    if (!rawName) return '';
    if (rawName === 'example_user') return names.userName || '';
    if (rawName === 'example_assistant') return names.charName || '';
    return rawName;
}

/**
 * Map one ST message content value onto a Responses input content value.
 * Strings pass through; content-part arrays map per role:
 * - `user` / `developer`: `input_text` / `input_image`
 * - `assistant`: `output_text` / `refusal` (Responses API rejects `input_text` and `input_image` on assistant items)
 * @param {any} content
 * @param {string} [role='user']
 * @returns {string|object[]}
 */
function convertMessageContent(content, role = 'user') {
    if (!Array.isArray(content)) {
        return stringifyMessageContent(content);
    }
    /** @type {object[]} */
    const parts = [];
    if (role === 'assistant') {
        for (const part of content) {
            if ((part?.type === 'text' || part?.type === 'output_text') && typeof part.text === 'string') {
                parts.push({ type: 'output_text', text: part.text });
            } else if (part?.type === 'refusal' && typeof part.refusal === 'string') {
                parts.push({ type: 'refusal', refusal: part.refusal });
            }
            // Assistant input items forbid input_text and input_image.
        }
        return parts.length > 0 ? parts : '';
    }
    for (const part of content) {
        if ((part?.type === 'text' || part?.type === 'input_text') && typeof part.text === 'string') {
            parts.push({ type: 'input_text', text: part.text });
        } else if (part?.type === 'image_url') {
            const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
            if (typeof url === 'string' && url.length > 0) {
                parts.push({ type: 'input_image', image_url: url });
            }
        } else if (part?.type === 'image'
            && typeof part.data === 'string' && part.data.length > 0
            && typeof part.mimeType === 'string' && part.mimeType.length > 0) {
            parts.push({ type: 'input_image', image_url: `data:${part.mimeType};base64,${part.data}` });
        } else if (part?.type === 'file') {
            const fileData = typeof part.file?.file_data === 'string' ? part.file.file_data.trim() : '';
            const filename = typeof part.file?.filename === 'string' ? part.file.filename.trim() : '';
            if (fileData.length > 0) {
                parts.push({
                    type: 'input_file',
                    ...(filename ? { filename } : {}),
                    file_data: fileData,
                });
            }
        }
        // Other part types have no Responses equivalent here; drop them.
    }
    return parts.length > 0 ? parts : '';
}

/**
 * Attach `reasoning.encrypted_content` to `requestBody.include` whenever
 * reasoning is active and stateless (`store === false`). Runs after additional
 * parameter overrides in `dispatchOpenAIResponses` so `store: true` or
 * `reasoning.effort: 'none'` overrides suppress encrypted reasoning inclusion,
 * and user-provided `include` entries are preserved.
 * @param {Record<string, any>} requestBody
 * @param {object} body
 */
function applyResponsesEncryptedReasoningInclude(requestBody, body) {
    if (requestBody.store !== false) {
        return;
    }
    const model = requestBody.model ?? body?.model;
    const caps = resolveModelCapabilities(model, { source: 'openai_responses' });
    if (caps.reasoning.mode === 'none') {
        return;
    }
    const effort = requestBody.reasoning && typeof requestBody.reasoning === 'object'
        ? requestBody.reasoning.effort
        : resolveOpenAIEffort(body?.reasoning_effort, model, { responsesApi: true });
    if (effort === 'none') {
        return;
    }
    const reasoningActive = Boolean(requestBody.reasoning) || caps.reasoning.mode === 'effort';
    if (!reasoningActive) {
        return;
    }
    if (Array.isArray(requestBody.include)) {
        if (!requestBody.include.includes('reasoning.encrypted_content')) {
            requestBody.include.push('reasoning.encrypted_content');
        }
    } else if (requestBody.include === undefined) {
        requestBody.include = ['reasoning.encrypted_content'];
    }
}

function canReplayResponsesOutputItems(message) {
    if (message?.role !== 'assistant' || !Array.isArray(message.responses_output_items) || message.responses_output_items.length === 0) {
        return false;
    }
    if (Array.isArray(message.content)) {
        return false;
    }
    const items = message.responses_output_items.filter(item => item && typeof item === 'object');
    if (items.length === 0) {
        return false;
    }
    const hasPlainReasoning = items.some((item) => {
        if (item.type !== 'reasoning') return false;
        const summaryHasText = Array.isArray(item.summary)
            && item.summary.some(part => typeof part?.text === 'string' && part.text.trim().length > 0);
        const contentHasText = Array.isArray(item.content)
            && item.content.some(part => typeof part?.text === 'string' && part.text.trim().length > 0);
        return summaryHasText || contentHasText;
    });
    if (hasPlainReasoning && message.reasoning === '') {
        return false;
    }
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const nativeCalls = items.filter(item => item.type === 'function_call');
    if (nativeCalls.length !== toolCalls.length) {
        return false;
    }
    if (toolCalls.length > 0) {
        const nativeCallIds = new Set(
            nativeCalls
                .map(item => String(item.call_id || item.id || ''))
                .filter(Boolean),
        );
        for (const tc of toolCalls) {
            if (!tc?.id || !nativeCallIds.has(String(tc.id))) {
                return false;
            }
        }
    }
    if (typeof message.content === 'string') {
        const expectedText = message.content.replace(/\r/g, '').trim();
        const textParts = [];
        const refusalParts = [];
        for (const item of items) {
            if (item.type !== 'message' || !Array.isArray(item.content)) continue;
            for (const part of item.content) {
                if (!part || typeof part !== 'object') continue;
                if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
                    textParts.push(part.text);
                } else if (part.type === 'refusal' && typeof part.refusal === 'string') {
                    refusalParts.push(part.refusal);
                }
            }
        }
        const nativeText = (textParts.length > 0 ? textParts.join('') : refusalParts.join('')).replace(/\r/g, '').trim();
        if (expectedText !== nativeText) {
            return false;
        }
    }
    return true;
}

/**
 * Build a Responses API request body from ST chat-completions generate_data.
 * Chat parameters with no Responses equivalent (stop / logit_bias / n /
 * penalties / seed) are intentionally dropped; they can be injected via the
 * CUSTOM-shared custom_include_body YAML blob.
 * @param {object} body generate_data
 * @param {{ applyEncryptedInclude?: boolean }} [options]
 * @returns {object} Responses create-request body
 */
export function buildResponsesRequestBody(body, { applyEncryptedInclude = true } = {}) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const names = getPromptNames({ body });
    /** @type {string[]} */
    const instructionsParts = [];
    /** @type {object[]} */
    const input = [];
    let inLeadingSystem = true;
    for (const message of messages) {
        const role = String(message?.role || '');
        const prefix = resolveMessageSpeakerPrefix(message, names);
        const skipGroupCheck = message?.name === 'example_assistant'
            ? (text) => Boolean(names.startsWithGroupName?.(text))
            : null;
        if (role === 'system' || role === 'developer') {
            const prefixedContent = applySpeakerPrefix(message.content, prefix, skipGroupCheck);
            const canFoldToInstructions = inLeadingSystem && !hasNonTextContentParts(prefixedContent);
            if (canFoldToInstructions) {
                const text = stringifyMessageContent(prefixedContent);
                if (text) instructionsParts.push(text);
                continue;
            }
            inLeadingSystem = false;
            const converted = convertMessageContent(prefixedContent, 'developer');
            if (converted !== '') {
                input.push({
                    role: 'developer',
                    content: converted,
                });
            }
            continue;
        }
        inLeadingSystem = false;
        if (role === 'tool') {
            input.push({
                type: 'function_call_output',
                call_id: String(message.tool_call_id || ''),
                output: convertMessageContent(message.content, 'tool'),
            });
            continue;
        }
        if (canReplayResponsesOutputItems(message)) {
            // Replay exact finalized Responses output items verbatim in original order
            // (preserving reasoning id/summary/encrypted_content, message id/metadata,
            // and function_call items for stateless store:false continuation).
            const clonedItems = message.responses_output_items
                .filter(item => item && typeof item === 'object')
                .map(item => structuredClone(item));
            if (prefix) {
                const firstMsgIdx = clonedItems.findIndex(item => item.type === 'message' && Array.isArray(item.content));
                const hasReasoningAfterFirstMsg = firstMsgIdx !== -1
                    && clonedItems.slice(firstMsgIdx + 1).some(item => item.type === 'reasoning');
                if (firstMsgIdx !== -1 && !hasReasoningAfterFirstMsg) {
                    const textPart = clonedItems[firstMsgIdx].content.find(
                        part => part && typeof part === 'object'
                            && (part.type === 'output_text' || part.type === 'text')
                            && typeof part.text === 'string'
                            && part.text.trim().length > 0,
                    );
                    if (textPart && !textPart.text.startsWith(`${prefix}: `) && !skipGroupCheck?.(textPart.text)) {
                        textPart.text = `${prefix}: ${textPart.text}`;
                    }
                }
            }
            input.push(...clonedItems);
            continue;
        }
        if (role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
            const rawText = stringifyMessageContent(message.content);
            const text = rawText ? stringifyMessageContent(applySpeakerPrefix(rawText, prefix, skipGroupCheck)) : '';
            if (text) input.push({ role: 'assistant', content: text });
            for (const toolCall of message.tool_calls) {
                input.push({
                    type: 'function_call',
                    call_id: String(toolCall.id || ''),
                    name: String(toolCall.function?.name || ''),
                    arguments: String(toolCall.function?.arguments || '{}'),
                });
            }
            continue;
        }
        const targetRole = role === 'assistant' ? 'assistant' : 'user';
        const prefixedContent = applySpeakerPrefix(message.content, prefix, skipGroupCheck);
        input.push({
            role: targetRole,
            content: convertMessageContent(prefixedContent, targetRole),
        });
    }

    /** @type {any} */
    const requestBody = {
        model: body.model,
        input,
        stream: Boolean(body.stream),
        store: false,
    };
    if (instructionsParts.length > 0) {
        requestBody.instructions = instructionsParts.join('\n\n');
    }

    const maxTokens = Number(body.max_completion_tokens ?? body.max_tokens);
    if (Number.isFinite(maxTokens) && maxTokens > 0) {
        requestBody.max_output_tokens = maxTokens;
    }

    const caps = resolveModelCapabilities(body.model, { source: 'openai_responses' });
    const responsesEffort = resolveOpenAIEffort(body.reasoning_effort, body.model, { responsesApi: true });
    if (caps.reasoning.mode !== 'none' && (responsesEffort || body.include_reasoning)) {
        requestBody.reasoning = {};
        if (responsesEffort) requestBody.reasoning.effort = responsesEffort;
        if (body.include_reasoning && responsesEffort !== 'none') requestBody.reasoning.summary = 'auto';
    }

    if (isParamAllowed(caps, 'temperature', { resolvedEffort: responsesEffort, apiFlavor: 'responses' })) {
        const temperature = Number(body.temperature);
        if (Number.isFinite(temperature)) requestBody.temperature = temperature;
        const topP = Number(body.top_p);
        if (Number.isFinite(topP)) requestBody.top_p = topP;
    }

    if (body.json_schema) {
        requestBody.text = {
            format: {
                type: 'json_schema',
                name: body.json_schema.name || 'response',
                ...(body.json_schema.description ? { description: body.json_schema.description } : {}),
                schema: body.json_schema.value,
                strict: body.json_schema.strict ?? true,
            },
        };
    }

    if (body.verbosity && caps.params.verbosity === 'supported') {
        requestBody.text ??= {};
        requestBody.text.verbosity = body.verbosity;
    }

    /** @type {object[]} */
    const tools = [];
    if (Array.isArray(body.tools)) {
        for (const tool of body.tools) {
            if (tool?.type === 'function' && tool.function?.name) {
                const fnTool = {
                    type: 'function',
                    name: tool.function.name,
                    description: tool.function.description,
                    parameters: tool.function.parameters,
                };
                if (typeof tool.function.strict === 'boolean') {
                    fnTool.strict = tool.function.strict;
                }
                tools.push(fnTool);
            }
        }
    }
    if (body.enable_web_search) {
        tools.push({ type: 'web_search' });
    }
    if (tools.length > 0) requestBody.tools = tools;

    if (body.tool_choice != null) {
        if (typeof body.tool_choice === 'object' && body.tool_choice?.type === 'function') {
            requestBody.tool_choice = { type: 'function', name: body.tool_choice.function?.name };
        } else {
            requestBody.tool_choice = body.tool_choice;
        }
    }

    if (applyEncryptedInclude) {
        applyResponsesEncryptedReasoningInclude(requestBody, body);
    }

    return requestBody;
}

/**
 * Dispatch a chat-completion request over the OpenAI Responses wire format.
 * Results flow via ctx.emit.{head,chunk,end,error}. Never touches Express.
 *
 * @param {object} ctx DispatchContext (see src/luker-dispatch/context.js)
 * @returns {Promise<void>}
 */
export async function dispatchOpenAIResponses(ctx) {
    const body = ctx.body || {};
    ctx.inspection.start();

    try {
        if (body.responses_auth === 'chatgpt') {
            const { CHATGPT_RESPONSES_URL, requestPlanResponse, toPlanRequest } = await import('../../../luker-chatgpt/responses.js');
            const subscriptionRequest = toPlanRequest(buildResponsesRequestBody(body));
            ctx.inspection.attach(CHATGPT_RESPONSES_URL, '', subscriptionRequest);
            const upstream = await requestPlanResponse(ctx, subscriptionRequest);
            return await relayUpstreamResponse(ctx, upstream, {
                label: 'ChatGPT',
                stream: Boolean(body.stream),
                logResponse: json => console.debug('ChatGPT result:', json?.status),
            });
        }
        const apiUrl = normalizeProviderBaseUrl('openai_responses', body.responses_url || DEFAULT_RESPONSES_BASE_URL);
        const hasSelfSuppliedAuth = shouldSuppressSavedSecretForCustomHeaders(body);
        const apiKey = hasSelfSuppliedAuth ? '' : ctx.secrets.read(SECRET_KEYS.OPENAI_RESPONSES);

        if (!apiKey && !hasSelfSuppliedAuth && !body.responses_url) {
            console.warn('OpenAI Responses API key is missing.');
            const err = createDispatchHttpError('OpenAI Responses API key is missing.', 400);
            ctx.inspection.fail(err, 400);
            ctx.emit.error(err);
            return;
        }

        /** @type {any} */
        const headers = {};
        const requestBody = buildResponsesRequestBody(body, { applyEncryptedInclude: false });
        applyAdditionalParameters(requestBody, headers, body);
        applyResponsesEncryptedReasoningInclude(requestBody, body);
        reapplyAdditionalBodyExcludes(requestBody, body);

        const endpointUrl = `${apiUrl}/responses`;
        const requestHeaders = {
            'Content-Type': 'application/json',
            ...(apiKey ? { 'Authorization': 'Bearer ' + apiKey } : {}),
        };
        mergeHeadersCaseInsensitive(requestHeaders, headers);
        ctx.inspection.attach(endpointUrl, resolveEffectiveApiKey(requestHeaders, apiKey, ['authorization', 'x-api-key', 'api-key', 'x-goog-api-key']), requestBody);

        console.debug('Responses request:', requestBody);

        const resp = await ctx.fetch(endpointUrl, {
            method: 'POST',
            headers: requestHeaders,
            body: JSON.stringify(requestBody),
            signal: ctx.signal,
        });

        await relayUpstreamResponse(ctx, resp, {
            label: 'Responses',
            stream: Boolean(requestBody.stream),
            logResponse: (json) => console.debug('Responses result:', json?.status),
        });
    } catch (err) {
        handleProviderDispatchError(ctx, err, 'Responses');
    }
}
