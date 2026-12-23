// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for Azure OpenAI chat completions.
// Consumes a DispatchContext (see src/luker-dispatch/context.js) and emits
// head/chunk/end/error events; never touches Express request/response.

import { AZURE_OPENAI_KEYS } from '../../../constants.js';
import { SECRET_KEYS } from '../../../secrets/manager.js';
import { embedOpenRouterMedia, serializeOutboundMessagesForSource } from '../../../prompt-converters.js';
import { resolveEffectiveApiKey } from '../../../request-inspector.js';
import { shouldSuppressSavedSecretForCustomHeaders } from '../../../additional-parameters.js';
import { createDispatchHttpError } from '../../context.js';
import { applyAdditionalParameters } from './custom-params.js';
import { hoistToolMediaToUserMessages } from './tool-media.js';
import {
    emitCapabilityConflict,
    handleProviderDispatchError,
    relayUpstreamResponse,
} from './upstream-relay.js';
import {
    normalizeChatRequest,
    resolveModelCapabilities,
    resolveReasoningEffort,
    validateChatRequest,
} from '../../../../public/scripts/lib/provider-capabilities.js';

/**
 * Dispatch an Azure OpenAI chat completion request through the transport-agnostic
 * event bus. Does NOT return a payload; results flow to the caller via
 * ctx.emit.{head,chunk,end,error}.
 *
 * @param {object} ctx DispatchContext (see src/luker-dispatch/context.js)
 * @returns {Promise<void>}
 */
export async function dispatchAzureOpenAI(ctx) {
    const body = ctx.body || {};
    ctx.inspection.start();
    const hasSelfSuppliedAuth = shouldSuppressSavedSecretForCustomHeaders(body);
    const apiKey = hasSelfSuppliedAuth ? '' : (ctx.secrets.read(SECRET_KEYS.AZURE_OPENAI) || '');

    const { azure_base_url, azure_deployment_name, azure_api_version } = body;
    if (!azure_base_url || !azure_deployment_name || !azure_api_version || (!apiKey && !hasSelfSuppliedAuth)) {
        const err = createDispatchHttpError('Azure OpenAI configuration is incomplete. Please provide Base URL, Deployment Name, API Version, and API Key in the connection settings.', 400);
        ctx.inspection.fail(err, 400);
        ctx.emit.error(err);
        return;
    }

    try {
        const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
        if (hasTools) {
            const capabilityConflict = validateChatRequest({
                source: 'azure_openai',
                model: body.model,
                hasTools: true,
                reasoningEffort: body.reasoning_effort,
            });
            if (capabilityConflict) {
                emitCapabilityConflict(ctx, capabilityConflict, 'Azure OpenAI');
                return;
            }
        }

        // Whitelist body fields per AZURE_OPENAI_KEYS.
        const apiRequestBody = /** @type {any} */ ({});
        for (const key of AZURE_OPENAI_KEYS) {
            if (Object.hasOwn(body, key)) {
                apiRequestBody[key] = body[key];
            }
        }
        if (Array.isArray(apiRequestBody.messages)) {
            const hoistedMessages = hoistToolMediaToUserMessages(apiRequestBody.messages);
            embedOpenRouterMedia(hoistedMessages, { audio: true, video: true });
            apiRequestBody.messages = serializeOutboundMessagesForSource(
                hoistedMessages,
                'azure_openai',
            );
        }

        // Structured Output translation.
        if (body.json_schema) {
            apiRequestBody.response_format = {
                type: 'json_schema',
                json_schema: {
                    name: body.json_schema.name,
                    strict: body.json_schema.strict ?? true,
                    schema: body.json_schema.value,
                },
            };
        }

        // Numeric logprobs → top_logprobs + boolean logprobs (OpenAI Chat spec).
        if (typeof apiRequestBody.logprobs === 'number' && apiRequestBody.logprobs > 0) {
            apiRequestBody.top_logprobs = apiRequestBody.logprobs;
            apiRequestBody.logprobs = true;
        }

        // Reasoning effort gating driven by the canonical capability table.
        const caps = resolveModelCapabilities(body.model, { source: 'azure_openai' });
        const rawEffort = (hasTools && caps.reasoning.azureToolsDisableReasoning)
            ? 'off'
            : body.reasoning_effort;
        const resolvedEffort = caps.reasoning.mode === 'effort'
            ? resolveReasoningEffort(rawEffort, caps)
            : undefined;
        apiRequestBody.reasoning_effort = resolvedEffort;

        // Unified capability normalization before applying user custom_include_body overrides.
        normalizeChatRequest(apiRequestBody, {
            source: 'azure_openai',
            model: body.model,
            resolvedEffort,
        });

        const url = new URL(`/openai/deployments/${azure_deployment_name}/chat/completions`, azure_base_url);
        url.searchParams.set('api-version', azure_api_version);
        const fetchUrl = url.toString();

        console.info(`Sending request to Azure OpenAI: ${fetchUrl}`);
        console.debug('Azure OpenAI Request Body:', apiRequestBody);

        const headers = {
            'Content-Type': 'application/json',
            ...(apiKey ? { 'api-key': apiKey } : {}),
        };
        applyAdditionalParameters(apiRequestBody, headers, body);
        ctx.inspection.attach(fetchUrl, resolveEffectiveApiKey(headers, apiKey, ['api-key', 'authorization', 'x-api-key']), apiRequestBody);

        const resp = await ctx.fetch(fetchUrl, {
            method: 'POST',
            signal: ctx.signal,
            body: JSON.stringify(apiRequestBody),
            headers,
        });

        await relayUpstreamResponse(ctx, resp, {
            label: 'Azure OpenAI',
            stream: Boolean(apiRequestBody.stream),
        });
    } catch (err) {
        handleProviderDispatchError(ctx, err, 'Azure OpenAI');
    }
}
