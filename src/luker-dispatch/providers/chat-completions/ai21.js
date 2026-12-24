// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for AI21 chat completions.
// Consumes a DispatchContext (see src/luker-dispatch/context.js) and emits
// head/chunk/end/error events; never touches Express request/response.

import { SECRET_KEYS } from '../../../secrets/manager.js';
import { convertAI21Messages, embedOpenRouterMedia, getPromptNames } from '../../../prompt-converters.js';
import { resolveEffectiveApiKey } from '../../../request-inspector.js';
import { shouldSuppressSavedSecretForCustomHeaders } from '../../../additional-parameters.js';
import { createDispatchHttpError } from '../../context.js';
import { applyAdditionalParameters } from './custom-params.js';
import { hoistToolMediaToUserMessages } from './tool-media.js';
import { handleProviderDispatchError, relayUpstreamResponse, resolveProxyCapableEndpoint } from './upstream-relay.js';

const API_AI21 = 'https://api.ai21.com/studio/v1';

/**
 * Dispatch an AI21 chat completion request through the transport-agnostic
 * event bus. Does NOT return a payload; results flow to the caller via
 * ctx.emit.{head,chunk,end,error}.
 *
 * @param {object} ctx DispatchContext (see src/luker-dispatch/context.js)
 * @returns {Promise<void>}
 */
export async function dispatchAI21(ctx) {
    const body = ctx.body || {};
    ctx.inspection.start();

    try {
        const endpoint = resolveProxyCapableEndpoint('ai21', body, API_AI21, SECRET_KEYS.AI21, ctx);
        const apiUrl = endpoint.url;
        const apiKey = endpoint.apiKey;
        const isCustomEndpoint = endpoint.mode !== 'official';

        if (!isCustomEndpoint && !apiKey && !shouldSuppressSavedSecretForCustomHeaders(body)) {
            console.warn('AI21 API key is missing.');
            const err = createDispatchHttpError('AI21 API key is missing', 400);
            ctx.inspection.fail(err, 400);
            ctx.emit.error(err);
            return;
        }

        const bodyParams = {};
        const messages = [...hoistToolMediaToUserMessages(body.messages)];
        // Hack to support JSON schema — mirror legacy sendAI21Request behavior:
        // AI21 has no dedicated schema field, so we append a user message
        // carrying the schema and switch response_format to json_object.
        if (body.json_schema) {
            bodyParams.response_format = { type: 'json_object' };
            const schemaMessage = {
                role: 'user',
                content: `JSON schema for the response:\n${JSON.stringify(body.json_schema.value, null, 4)}`,
            };
            messages.push(schemaMessage);
        }

        const convertedPrompt = convertAI21Messages(messages, getPromptNames({ body }), { isCustomEndpoint });
        embedOpenRouterMedia(convertedPrompt, { audio: true, video: true });
        const useTools = Array.isArray(body.tools) && body.tools.length > 0;
        // AI21 requires stream=false when tools are present, and n must be 1 when streaming.
        const forceNonStreaming = useTools || Number(body.n) > 1;
        const requestBody = {
            messages: convertedPrompt,
            model: body.model,
            max_tokens: body.max_tokens,
            temperature: body.temperature,
            top_p: body.top_p,
            stop: body.stop,
            stream: forceNonStreaming ? false : Boolean(body.stream),
            n: body.n,
            tools: body.tools,
            ...bodyParams,
        };

        const fetchUrl = apiUrl.endsWith('/') ? apiUrl + 'chat/completions' : apiUrl + '/chat/completions';
        const headers = {
            'accept': 'application/json',
            'content-type': 'application/json',
            ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}),
        };
        applyAdditionalParameters(requestBody, headers, body);
        ctx.inspection.attach(fetchUrl, resolveEffectiveApiKey(headers, apiKey, ['authorization']), requestBody);

        console.debug('AI21 request:', requestBody);

        const resp = await ctx.fetch(fetchUrl, {
            method: 'POST',
            signal: ctx.signal,
            body: JSON.stringify(requestBody),
            headers,
        });

        await relayUpstreamResponse(ctx, resp, {
            label: 'AI21',
            stream: Boolean(requestBody.stream),
        });
    } catch (err) {
        handleProviderDispatchError(ctx, err, 'AI21');
    }
}
