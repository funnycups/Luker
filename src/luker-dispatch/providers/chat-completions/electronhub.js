// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for Electron Hub chat completions.
// Consumes a DispatchContext (see src/luker-dispatch/context.js) and emits
// head/chunk/end/error events; never touches Express request/response.

import { SECRET_KEYS } from '../../../secrets/manager.js';
import {
    cachingAtDepthForOpenRouterClaude,
    cachingSystemPromptForOpenRouter,
    embedOpenRouterMedia,
    renameAssistantReasoningToReasoningContent,
    serializeOutboundMessagesForSource,
} from '../../../prompt-converters.js';
import { resolveEffectiveApiKey } from '../../../request-inspector.js';
import { shouldSuppressSavedSecretForCustomHeaders } from '../../../additional-parameters.js';
import { createDispatchHttpError } from '../../context.js';
import { applyAdditionalParameters } from './custom-params.js';
import { passthroughReasoningEffort } from './reasoning-params.js';
import { hoistToolMediaToUserMessages } from './tool-media.js';
import {
    handleProviderDispatchError,
    relayUpstreamResponse,
    resolveClaudeCacheConfig,
    resolveProxyCapableEndpoint,
} from './upstream-relay.js';
import { normalizeChatRequest } from '../../../../public/scripts/lib/provider-capabilities.js';

const API_ELECTRONHUB = 'https://api.electronhub.ai/v1';

/**
 * Dispatch an Electron Hub chat completion request through the transport-agnostic
 * event bus. Does NOT return a payload; results flow to the caller via
 * ctx.emit.{head,chunk,end,error}.
 *
 * @param {object} ctx DispatchContext (see src/luker-dispatch/context.js)
 * @returns {Promise<void>}
 */
export async function dispatchElectronHub(ctx) {
    const body = ctx.body || {};
    ctx.inspection.start();

    try {
        const endpoint = resolveProxyCapableEndpoint('electronhub', body, API_ELECTRONHUB, SECRET_KEYS.ELECTRONHUB, ctx);
        const apiUrl = endpoint.url;
        const apiKey = endpoint.apiKey;
        const isCustomEndpoint = endpoint.mode !== 'official';

        if (!isCustomEndpoint && !apiKey && !shouldSuppressSavedSecretForCustomHeaders(body)) {
            console.warn('Electron Hub key is missing.');
            const err = createDispatchHttpError('Electron Hub key is missing', 400);
            ctx.inspection.fail(err, 400);
            ctx.emit.error(err);
            return;
        }

        const bodyParams = {};
        const { cacheTTL, enableSystemPromptCache, cachingAtDepth } = resolveClaudeCacheConfig(body);

        if (body.enable_web_search) {
            bodyParams.web_search = true;
        }

        if (Array.isArray(body.tools) && body.tools.length > 0) {
            bodyParams.tools = body.tools;
            bodyParams.tool_choice = body.tool_choice;
        }

        const effort = passthroughReasoningEffort(body.reasoning_effort);
        const reasoning = {};
        if (effort) reasoning.effort = effort;
        if (!body.include_reasoning) reasoning.exclude = true;
        if (Object.keys(reasoning).length) bodyParams.reasoning = reasoning;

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

        const isClaude = /^claude-/.test(body.model);
        const hoistedMessages = Array.isArray(body.messages)
            ? hoistToolMediaToUserMessages(body.messages)
            : body.messages;
        embedOpenRouterMedia(hoistedMessages, { audio: true, video: true });
        renameAssistantReasoningToReasoningContent(hoistedMessages);

        if (Array.isArray(hoistedMessages) && isClaude) {
            if (enableSystemPromptCache) {
                cachingSystemPromptForOpenRouter(hoistedMessages, cacheTTL);
            }

            if (cachingAtDepth !== -1) {
                cachingAtDepthForOpenRouterClaude(hoistedMessages, cachingAtDepth, cacheTTL);
            }
        }

        const requestBody = {
            'messages': serializeOutboundMessagesForSource(hoistedMessages, 'electronhub', {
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
            'top_p': body.top_p,
            'top_k': body.top_k,
            'logit_bias': body.logit_bias,
            'seed': body.seed,
            ...bodyParams,
        };

        const fetchUrl = apiUrl.endsWith('/') ? apiUrl + 'chat/completions' : apiUrl + '/chat/completions';
        const headers = {
            'Content-Type': 'application/json',
            ...(apiKey ? { 'Authorization': 'Bearer ' + apiKey } : {}),
        };
        normalizeChatRequest(requestBody, { source: 'electronhub', model: body.model, resolvedEffort: bodyParams.reasoning?.effort });
        applyAdditionalParameters(requestBody, headers, body);
        ctx.inspection.attach(fetchUrl, resolveEffectiveApiKey(headers, apiKey, ['authorization']), requestBody);

        console.debug('Electron Hub request:', requestBody);

        const resp = await ctx.fetch(fetchUrl, {
            method: 'POST',
            signal: ctx.signal,
            body: JSON.stringify(requestBody),
            headers,
        });

        await relayUpstreamResponse(ctx, resp, {
            label: 'Electron Hub',
            stream: Boolean(requestBody.stream),
        });
    } catch (err) {
        handleProviderDispatchError(ctx, err, 'Electron Hub');
    }
}
