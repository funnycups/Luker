// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for Chutes chat completions.
// Consumes a DispatchContext (see src/luker-dispatch/context.js) and emits
// head/chunk/end/error events; never touches Express request/response.

import { SECRET_KEYS } from '../../../secrets/manager.js';
import {
    embedOpenRouterMedia,
    renameAssistantReasoningToReasoningContent,
    serializeOutboundMessagesForSource,
} from '../../../prompt-converters.js';
import { resolveEffectiveApiKey } from '../../../request-inspector.js';
import { shouldSuppressSavedSecretForCustomHeaders } from '../../../additional-parameters.js';
import { createDispatchHttpError } from '../../context.js';
import { applyAdditionalParameters } from './custom-params.js';
import { normalizeReasoningToken } from './reasoning-params.js';
import { hoistToolMediaToUserMessages } from './tool-media.js';
import { handleProviderDispatchError, relayUpstreamResponse, resolveProxyCapableEndpoint } from './upstream-relay.js';
import { normalizeChatRequest } from '../../../../public/scripts/lib/provider-capabilities.js';

const API_CHUTES = 'https://llm.chutes.ai/v1';

/**
 * Dispatch a Chutes chat completion request through the transport-agnostic
 * event bus. Does NOT return a payload; results flow to the caller via
 * ctx.emit.{head,chunk,end,error}.
 *
 * @param {object} ctx DispatchContext (see src/luker-dispatch/context.js)
 * @returns {Promise<void>}
 */
export async function dispatchChutes(ctx) {
    const body = ctx.body || {};
    ctx.inspection.start();

    try {
        const endpoint = resolveProxyCapableEndpoint('chutes', body, API_CHUTES, SECRET_KEYS.CHUTES, ctx);
        const apiUrl = endpoint.url;
        const apiKey = endpoint.apiKey;
        const isCustomEndpoint = endpoint.mode !== 'official';

        if (!isCustomEndpoint && !apiKey && !shouldSuppressSavedSecretForCustomHeaders(body)) {
            console.warn('Chutes key is missing.');
            const err = createDispatchHttpError('Chutes key is missing', 400);
            ctx.inspection.fail(err, 400);
            ctx.emit.error(err);
            return;
        }

        const bodyParams = {};

        if (Array.isArray(body.tools) && body.tools.length > 0) {
            bodyParams.tools = body.tools;
            bodyParams.tool_choice = body.tool_choice;
        }

        if (body.logprobs > 0) {
            bodyParams.top_logprobs = body.logprobs;
            bodyParams.logprobs = true;
        }

        if (body.json_schema) {
            bodyParams.response_format = {
                type: 'json_schema',
                json_schema: {
                    name: body.json_schema.name,
                    description: body.json_schema.description,
                    schema: body.json_schema.value,
                    strict: body.json_schema.strict ?? true,
                },
            };
        }

        const chutesToken = normalizeReasoningToken(body.reasoning_effort);
        if (chutesToken !== 'auto') {
            bodyParams.enable_thinking = chutesToken !== 'off';
        }

        const hoistedMessages = hoistToolMediaToUserMessages(body.messages);
        embedOpenRouterMedia(hoistedMessages, { audio: true, video: true });
        renameAssistantReasoningToReasoningContent(hoistedMessages);

        const requestBody = {
            'messages': serializeOutboundMessagesForSource(hoistedMessages, 'chutes', {
                isCustomEndpoint,
                preserveToolCallExtraContent: isCustomEndpoint,
                preserveReasoningContent: isCustomEndpoint,
            }),
            'model': body.model,
            'temperature': body.temperature,
            'max_tokens': body.max_tokens,
            'stream': body.stream,
            'presence_penalty': body.presence_penalty,
            'frequency_penalty': body.frequency_penalty,
            'repetition_penalty': body.repetition_penalty,
            'min_p': body.min_p,
            'top_p': body.top_p,
            'top_k': body.top_k,
            'seed': body.seed,
            'stop': body.stop,
            'logit_bias': body.logit_bias,
            ...bodyParams,
        };

        const fetchUrl = apiUrl.endsWith('/') ? apiUrl + 'chat/completions' : apiUrl + '/chat/completions';
        const headers = {
            'Content-Type': 'application/json',
            ...(apiKey ? { 'Authorization': 'Bearer ' + apiKey } : {}),
        };
        normalizeChatRequest(requestBody, { source: 'chutes', model: body.model, reasoningActive: bodyParams.enable_thinking });
        applyAdditionalParameters(requestBody, headers, body);
        ctx.inspection.attach(fetchUrl, resolveEffectiveApiKey(headers, apiKey, ['authorization']), requestBody);

        console.debug('Chutes request:', requestBody);

        const resp = await ctx.fetch(fetchUrl, {
            method: 'POST',
            signal: ctx.signal,
            body: JSON.stringify(requestBody),
            headers,
        });

        await relayUpstreamResponse(ctx, resp, {
            label: 'Chutes',
            stream: Boolean(requestBody.stream),
        });
    } catch (err) {
        handleProviderDispatchError(ctx, err, 'Chutes');
    }
}
