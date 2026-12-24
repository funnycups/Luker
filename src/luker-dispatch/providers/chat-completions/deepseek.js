// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for DeepSeek chat completions.
// Consumes a DispatchContext (see src/luker-dispatch/context.js) and emits
// head/chunk/end/error events; never touches Express request/response.

import { SECRET_KEYS } from '../../../secrets/manager.js';
import {
    postProcessPrompt,
    PROMPT_PROCESSING_TYPE,
    addAssistantPrefix,
    embedOpenRouterMedia,
    ensureDeepSeekReasoningContent,
    getPromptNames,
    serializeOutboundMessagesForSource,
    stripNonChatReplayFields,
} from '../../../prompt-converters.js';
import { isInvalidUrlError, resolveUpstreamEndpoint } from '../../../util/upstream-endpoint.js';
import { resolveEffectiveApiKey } from '../../../request-inspector.js';
import { mergeHeadersCaseInsensitive, shouldSuppressSavedSecretForCustomHeaders } from '../../../additional-parameters.js';
import { attachDispatchHttpStatus, createDispatchHttpError } from '../../context.js';
import { applyAdditionalParameters } from './custom-params.js';
import { normalizeReasoningToken } from './reasoning-params.js';
import { hoistToolMediaToUserMessages } from './tool-media.js';
import { handleProviderDispatchError, relayUpstreamResponse } from './upstream-relay.js';
import {
    normalizeChatRequest,
    resolveModelCapabilities,
} from '../../../../public/scripts/lib/provider-capabilities.js';

const API_DEEPSEEK = 'https://api.deepseek.com/beta';

/**
 * Dispatch a DeepSeek chat completion request through the transport-agnostic
 * event bus. Does NOT return a payload; results flow to the caller via
 * ctx.emit.{head,chunk,end,error}.
 *
 * @param {object} ctx DispatchContext (see src/luker-dispatch/context.js)
 * @returns {Promise<void>}
 */
export async function dispatchDeepSeek(ctx) {
    const body = ctx.body || {};
    ctx.inspection.start();

    const hasSelfSuppliedAuth = shouldSuppressSavedSecretForCustomHeaders(body);
    let endpoint;
    try {
        endpoint = resolveUpstreamEndpoint({
            source: 'deepseek',
            body,
            defaultUrl: API_DEEPSEEK,
            readSecret: () => (hasSelfSuppliedAuth ? '' : ctx.secrets.read(SECRET_KEYS.DEEPSEEK)),
        });
        new URL(endpoint.url);
    } catch (parseErr) {
        if (isInvalidUrlError(parseErr)) {
            const err = createDispatchHttpError(`DeepSeek upstream URL invalid: ${parseErr?.message || parseErr}`, 400);
            ctx.inspection.fail(err, 400);
            ctx.emit.error(err);
            return;
        }
        const taggedErr = attachDispatchHttpStatus(parseErr, 400);
        ctx.inspection.fail(taggedErr, taggedErr.status);
        ctx.emit.error(taggedErr);
        return;
    }

    const { url: apiUrl, apiKey, mode: endpointMode } = endpoint;

    if (endpointMode === 'official' && !apiKey && !hasSelfSuppliedAuth) {
        console.warn('DeepSeek API key is missing.');
        const err = createDispatchHttpError('DeepSeek API key is missing', 400);
        ctx.inspection.fail(err, 400);
        ctx.emit.error(err);
        return;
    }

    try {
        const bodyParams = {};
        const headers = {};
        const isCustomEndpoint = endpointMode !== 'official';
        const deepseekCaps = resolveModelCapabilities(body.model, { source: 'deepseek', isCustomEndpoint });
        const reasoningToken = normalizeReasoningToken(body.reasoning_effort);
        const thinkingActive = deepseekCaps.reasoning.alwaysOn
            || (reasoningToken !== 'auto' && reasoningToken !== 'off');

        if (body.logprobs > 0) {
            bodyParams.top_logprobs = body.logprobs;
            bodyParams.logprobs = true;
        }

        if (Array.isArray(body.tools) && body.tools.length > 0) {
            bodyParams.tools = structuredClone(body.tools);
            bodyParams.tool_choice = body.tool_choice;

            // DeepSeek doesn't permit empty required arrays.
            bodyParams.tools.forEach(tool => {
                const required = tool?.function?.parameters?.required;
                if (Array.isArray(required) && required.length === 0) {
                    delete tool.function.parameters.required;
                }
            });
        }

        const inputMessages = Array.isArray(body.messages) ? [...body.messages] : [];

        // Hack to support JSON schema — mirror legacy sendDeepSeekRequest behavior:
        // DeepSeek has no dedicated schema field, so we append a user message
        // carrying the schema and switch response_format to json_object.
        if (body.json_schema) {
            bodyParams.response_format = { type: 'json_object' };
            inputMessages.push({
                role: 'user',
                content: `JSON schema for the response:\n${JSON.stringify(body.json_schema.value, null, 4)}`,
            });
        }

        // Hoist tool-result images into synthetic user turns BEFORE stripping
        // non-user image blocks, and preserve tool / tool_calls messages when
        // image removal leaves an empty content array.
        const hoistedMessages = hoistToolMediaToUserMessages(stripNonChatReplayFields(inputMessages));
        const filteredMessages = hoistedMessages.flatMap((message) => {
            if (!message || typeof message !== 'object' || message.role === 'user' || !Array.isArray(message.content)) {
                return [message];
            }
            const content = message.content.filter(block => block?.type !== 'image_url' && block?.type !== 'image');
            if (content.length > 0) {
                return [{ ...message, content }];
            }
            if (message.role === 'tool' || (Array.isArray(message.tool_calls) && message.tool_calls.length > 0)) {
                return [{ ...message, content: '' }];
            }
            return [];
        });

        const processedMessages = addAssistantPrefix(
            postProcessPrompt(
                filteredMessages,
                PROMPT_PROCESSING_TYPE.SEMI,
                getPromptNames({ body }),
            ),
            bodyParams.tools,
            'prefix',
        );
        embedOpenRouterMedia(processedMessages, { audio: true, video: true });
        ensureDeepSeekReasoningContent(processedMessages);
        const outboundMessages = serializeOutboundMessagesForSource(processedMessages, 'deepseek', {
            isCustomEndpoint,
            preserveToolCallExtraContent: isCustomEndpoint,
            preserveReasoningContent: true,
        });

        if (reasoningToken !== 'auto') {
            bodyParams.thinking = { type: reasoningToken === 'off' ? 'disabled' : 'enabled' };
            if (reasoningToken !== 'off') {
                bodyParams.reasoning_effort = reasoningToken;
            }
        }

        const requestBody = {
            'messages': outboundMessages,
            'model': body.model,
            'temperature': body.temperature,
            'max_tokens': body.max_tokens,
            'stream': body.stream,
            'top_p': body.top_p,
            'stop': body.stop,
            'seed': body.seed,
            'presence_penalty': body.presence_penalty,
            'frequency_penalty': body.frequency_penalty,
            ...bodyParams,
        };

        normalizeChatRequest(requestBody, {
            source: 'deepseek',
            model: body.model,
            reasoningActive: thinkingActive,
            isCustomEndpoint,
        });
        applyAdditionalParameters(requestBody, headers, body);

        const fetchUrl = apiUrl.endsWith('/') ? apiUrl + 'chat/completions' : apiUrl + '/chat/completions';
        const requestHeaders = {
            'Content-Type': 'application/json',
            ...(apiKey ? { 'Authorization': 'Bearer ' + apiKey } : {}),
        };
        mergeHeadersCaseInsensitive(requestHeaders, headers);
        ctx.inspection.attach(fetchUrl, resolveEffectiveApiKey(requestHeaders, apiKey, ['authorization', 'x-api-key', 'api-key']), requestBody);

        console.debug('DeepSeek request:', requestBody);

        const resp = await ctx.fetch(fetchUrl, {
            method: 'POST',
            signal: ctx.signal,
            body: JSON.stringify(requestBody),
            headers: requestHeaders,
        });

        await relayUpstreamResponse(ctx, resp, {
            label: 'DeepSeek',
            stream: Boolean(requestBody.stream),
        });
    } catch (err) {
        handleProviderDispatchError(ctx, err, 'DeepSeek');
    }
}
