// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for xAI (Grok) chat completions.
// Consumes a DispatchContext (see src/luker-dispatch/context.js) and emits
// head/chunk/end/error events; never touches Express request/response.

import { SECRET_KEYS } from '../../../secrets/manager.js';
import { convertXAIMessages, embedOpenRouterMedia, getPromptNames, renameAssistantReasoningToReasoningContent, serializeOutboundMessagesForSource } from '../../../prompt-converters.js';
import { resolveEffectiveApiKey } from '../../../request-inspector.js';
import { shouldSuppressSavedSecretForCustomHeaders } from '../../../additional-parameters.js';
import { attachDispatchHttpStatus, createDispatchHttpError } from '../../context.js';
import { applyAdditionalParameters } from './custom-params.js';
import { hoistToolMediaToUserMessages } from './tool-media.js';
import { handleProviderDispatchError, relayUpstreamResponse } from './upstream-relay.js';
import { isInvalidUrlError, resolveUpstreamEndpoint } from '../../../util/upstream-endpoint.js';
import {
    normalizeChatRequest,
    resolveModelCapabilities,
    resolveReasoningEffort,
} from '../../../../public/scripts/lib/provider-capabilities.js';

const API_XAI = 'https://api.x.ai/v1';

/**
 * Dispatch an xAI chat completion request through the transport-agnostic
 * event bus. Does NOT return a payload; results flow to the caller via
 * ctx.emit.{head,chunk,end,error}.
 *
 * @param {object} ctx DispatchContext (see src/luker-dispatch/context.js)
 * @returns {Promise<void>}
 */
export async function dispatchXai(ctx) {
    const body = ctx.body || {};
    ctx.inspection.start();

    const hasSelfSuppliedAuth = shouldSuppressSavedSecretForCustomHeaders(body);
    let endpoint;
    try {
        endpoint = resolveUpstreamEndpoint({
            source: 'xai',
            body,
            defaultUrl: API_XAI,
            readSecret: () => (hasSelfSuppliedAuth ? '' : ctx.secrets.read(SECRET_KEYS.XAI)),
        });
        new URL(endpoint.url);
    } catch (parseErr) {
        if (isInvalidUrlError(parseErr)) {
            const err = createDispatchHttpError(`xAI upstream URL invalid: ${parseErr?.message || parseErr}`, 400);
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
        console.warn('xAI API key is missing.');
        const err = createDispatchHttpError('xAI API key is missing', 400);
        ctx.inspection.fail(err, 400);
        ctx.emit.error(err);
        return;
    }

    try {
        const isCustomEndpoint = endpointMode !== 'official';
        const xaiCaps = resolveModelCapabilities(body.model, { source: 'xai', isCustomEndpoint });
        const bodyParams = {};

        if (body.logprobs > 0) {
            bodyParams.top_logprobs = body.logprobs;
            bodyParams.logprobs = true;
        }

        if (Array.isArray(body.tools) && body.tools.length > 0) {
            bodyParams.tools = body.tools;
            bodyParams.tool_choice = body.tool_choice;
        }

        if (Array.isArray(body.stop) && body.stop.length > 0) {
            bodyParams.stop = body.stop;
        }

        if (xaiCaps.reasoning.mode !== 'none') {
            const xaiEffort = resolveReasoningEffort(body.reasoning_effort, xaiCaps);
            if (xaiEffort) {
                bodyParams.reasoning_effort = xaiEffort;
            }
        }

        if (body.json_schema) {
            bodyParams.response_format = {
                type: 'json_schema',
                json_schema: {
                    name: body.json_schema.name,
                    strict: body.json_schema.strict ?? true,
                    schema: body.json_schema.value,
                },
            };
        }

        const convertedMessages = convertXAIMessages(hoistToolMediaToUserMessages(body.messages), getPromptNames({ body }));
        embedOpenRouterMedia(convertedMessages, { audio: true, video: true });
        if (isCustomEndpoint) {
            renameAssistantReasoningToReasoningContent(convertedMessages);
        }
        const processedMessages = serializeOutboundMessagesForSource(
            convertedMessages,
            'xai',
            {
                preserveToolCallExtraContent: isCustomEndpoint,
                preserveReasoningContent: isCustomEndpoint,
            },
        );

        const requestBody = {
            'messages': processedMessages,
            'model': body.model,
            'temperature': body.temperature,
            'max_tokens': body.max_tokens,
            'max_completion_tokens': body.max_completion_tokens,
            'stream': body.stream,
            'presence_penalty': body.presence_penalty,
            'frequency_penalty': body.frequency_penalty,
            'top_p': body.top_p,
            'seed': body.seed,
            'n': body.n,
            ...bodyParams,
        };

        normalizeChatRequest(requestBody, {
            source: 'xai',
            model: body.model,
            resolvedEffort: bodyParams.reasoning_effort,
            isCustomEndpoint,
        });

        const fetchUrl = apiUrl.endsWith('/') ? apiUrl + 'chat/completions' : apiUrl + '/chat/completions';
        const headers = {
            'Content-Type': 'application/json',
            ...(apiKey ? { 'Authorization': 'Bearer ' + apiKey } : {}),
        };
        applyAdditionalParameters(requestBody, headers, body);
        ctx.inspection.attach(fetchUrl, resolveEffectiveApiKey(headers, apiKey, ['authorization']), requestBody);

        console.debug('xAI request:', requestBody);

        const resp = await ctx.fetch(fetchUrl, {
            method: 'POST',
            signal: ctx.signal,
            body: JSON.stringify(requestBody),
            headers,
        });

        await relayUpstreamResponse(ctx, resp, {
            label: 'xAI',
            stream: Boolean(requestBody.stream),
        });
    } catch (err) {
        handleProviderDispatchError(ctx, err, 'xAI');
    }
}
