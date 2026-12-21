// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for Google MakerSuite (Google AI Studio) and Google Vertex AI
// chat completions. Both CHAT_COMPLETION_SOURCES.MAKERSUITE and
// CHAT_COMPLETION_SOURCES.VERTEXAI route through this function, distinguished
// by `ctx.body.chat_completion_source`.
// Consumes a DispatchContext (see src/luker-dispatch/context.js) and emits
// head/chunk/end/error events; never touches Express request/response.

import util from 'node:util';

import {
    CHAT_COMPLETION_SOURCES,
    GEMINI_SAFETY,
    VERTEX_SAFETY,
} from '../../../constants.js';
import { SECRET_KEYS } from '../../../secrets/manager.js';
import { getVertexAIAuth, getProjectIdFromServiceAccount } from '../../../endpoints/google.js';
import { getVertexApiHost } from '../../../endpoints/vertex-host.js';
import {
    convertGooglePrompt,
    calculateGoogleBudgetTokens,
    getPromptNames,
} from '../../../prompt-converters.js';
import {
    buildGeminiFunctionDeclaration,
    convertGeminiToolChoice,
    getConfigValue,
    isValidHostLabel,
} from '../../../util.js';
import {
    resolveModelCapabilities,
    resolveReasoningEffort,
    validateChatRequest,
} from '../../../../public/scripts/lib/provider-capabilities.js';
import {
    isStringSchemaNode,
    normalizeStreamingToolReplyConfig,
    resolveSchemaPropertyAtPath,
} from '../../../../public/scripts/lib/streaming-tool-reply.js';
import { resolveEffectiveApiKey } from '../../../request-inspector.js';
import { attachDispatchHttpStatus, createDispatchHttpError } from '../../context.js';
import { applyAdditionalParameters } from './custom-params.js';
import { normalizeReasoningToken } from './reasoning-params.js';
import {
    emitCapabilityConflict,
    handleProviderDispatchError,
    relayUpstreamResponse,
} from './upstream-relay.js';
import {
    isInvalidUrlError,
    resolveUpstreamEndpoint,
    resolveVertexBaseUrl,
} from '../../../util/upstream-endpoint.js';
import { createFetchAbortError } from '../../../util/node-fetch.js';

const API_MAKERSUITE = 'https://generativelanguage.googleapis.com';

/**
 * Build a minimal request shim for helpers (getVertexAIAuth) that expect
 * `.body` and `.user.directories`.
 * @param {object} ctx DispatchContext
 * @returns {{ body: any, user: { directories: any } }}
 */
function buildLegacyRequestShim(ctx) {
    return {
        body: ctx.body,
        user: { directories: ctx.user?.directories },
    };
}

/**
 * Dispatch a MakerSuite / Vertex AI chat completion request through the
 * transport-agnostic event bus. Does NOT return a payload; results flow to
 * the caller via ctx.emit.{head,chunk,end,error}.
 *
 * @param {object} ctx DispatchContext (see src/luker-dispatch/context.js)
 * @returns {Promise<void>}
 */
export async function dispatchMakerSuite(ctx) {
    const body = ctx.body || {};
    ctx.inspection.start();
    const useVertexAi = body.chat_completion_source === CHAT_COMPLETION_SOURCES.VERTEXAI;
    const apiName = useVertexAi ? 'Google Vertex AI' : 'Google AI Studio';

    let apiUrl;
    let apiKey = '';
    let authHeader;
    let authType;
    let authProjectId = '';
    let endpointMode = 'official';
    const vertexRegion = body.vertexai_region || 'us-central1';

    if (useVertexAi) {
        if (!isValidHostLabel(vertexRegion)) {
            console.warn('Vertex AI region is not valid');
            const err = createDispatchHttpError('Vertex AI region is not valid.', 400);
            ctx.inspection.fail(err, 400);
            ctx.emit.error(err);
            return;
        }
        let vertexEndpoint;
        try {
            vertexEndpoint = resolveVertexBaseUrl(body, vertexRegion, getVertexApiHost);
            new URL(vertexEndpoint.origin);
        } catch (parseErr) {
            if (isInvalidUrlError(parseErr)) {
                const err = createDispatchHttpError(`${apiName} upstream URL invalid: ${parseErr?.message || parseErr}`, 400);
                ctx.inspection.fail(err, 400);
                ctx.emit.error(err);
                return;
            }
            const taggedErr = attachDispatchHttpStatus(parseErr, 400);
            ctx.inspection.fail(taggedErr, taggedErr.status);
            ctx.emit.error(taggedErr);
            return;
        }
        apiUrl = vertexEndpoint.origin.replace(/\/$/, '');
        endpointMode = vertexEndpoint.mode;
        try {
            const auth = await getVertexAIAuth(buildLegacyRequestShim(ctx), { signal: ctx.signal });
            authHeader = auth.authHeader;
            authType = auth.authType;
            apiKey = auth.apiKey || '';
            authProjectId = auth.projectId || '';
            console.debug(`Using Vertex AI authentication type: ${authType}`);
        } catch (authErr) {
            if (authErr?.name === 'AbortError' || authErr?.code === 'ABORT_ERR' || ctx.signal?.aborted) {
                handleProviderDispatchError(ctx, authErr, apiName);
                return;
            }
            console.warn(`${apiName} authentication failed: ${authErr.message}`);
            const taggedAuthErr = attachDispatchHttpStatus(authErr, 400);
            ctx.inspection.fail(taggedAuthErr, taggedAuthErr.status);
            ctx.emit.error(taggedAuthErr);
            return;
        }
        if (ctx.signal?.aborted) {
            handleProviderDispatchError(ctx, createFetchAbortError(ctx.signal.reason), apiName);
            return;
        }
    } else {
        let endpoint;
        try {
            endpoint = resolveUpstreamEndpoint({
                source: 'makersuite',
                body,
                defaultUrl: API_MAKERSUITE,
                readSecret: () => ctx.secrets.read(SECRET_KEYS.MAKERSUITE),
            });
            new URL(endpoint.url);
        } catch (parseErr) {
            if (isInvalidUrlError(parseErr)) {
                const err = createDispatchHttpError(`${apiName} upstream URL invalid: ${parseErr?.message || parseErr}`, 400);
                ctx.inspection.fail(err, 400);
                ctx.emit.error(err);
                return;
            }
            const taggedErr = attachDispatchHttpStatus(parseErr, 400);
            ctx.inspection.fail(taggedErr, taggedErr.status);
            ctx.emit.error(taggedErr);
            return;
        }
        apiUrl = endpoint.url.replace(/\/$/, '');
        apiKey = endpoint.apiKey;
        endpointMode = endpoint.mode;

        if (endpointMode === 'official' && !apiKey) {
            console.warn(`${apiName} API key is missing.`);
            const err = createDispatchHttpError(`${apiName} API key is missing`, 400);
            ctx.inspection.fail(err, 400);
            ctx.emit.error(err);
            return;
        }

        authHeader = `Bearer ${apiKey}`;
        authType = 'api_key';
    }

    const model = String(body.model);
    const stream = Boolean(body.stream);
    const enableWebSearch = Boolean(body.enable_web_search);
    const requestImages = Boolean(body.request_images);
    const reasoningEffort = String(body.reasoning_effort);
    const includeReasoning = Boolean(body.include_reasoning);
    const aspectRatio = typeof body.request_image_aspect_ratio === 'string' ? body.request_image_aspect_ratio.trim() : '';
    const imageSize = typeof body.request_image_resolution === 'string' ? body.request_image_resolution.trim() : '';
    const caps = resolveModelCapabilities(model, { source: useVertexAi ? 'vertexai' : 'makersuite' });
    const normalizedModelId = String(caps.modelId || model).replace(/^.*\//, '');
    const isGeminiHelium = /^gemini-helium(?:-|$)/i.test(normalizedModelId);
    const isGemini4 = /^gemini-(?:4|helium)(?:-|$)/i.test(normalizedModelId);

    const responseMimeType = body.responseMimeType ?? (body.json_schema ? 'application/json' : undefined);
    const responseSchema = body.responseSchema ?? (body.json_schema ? body.json_schema.value : undefined);

    const generationConfig = {
        stopSequences: body.stop,
        candidateCount: 1,
        maxOutputTokens: body.max_tokens,
        temperature: body.temperature,
        topP: body.top_p,
        topK: body.top_k || undefined,
        responseMimeType: responseMimeType,
        responseSchema: responseSchema,
        seed: body.seed,
    };

    const functionDeclarations = [];
    const customTools = [];
    if (Array.isArray(body.tools) && body.tools.length > 0) {
        for (const tool of body.tools) {
            if (tool?.type === 'function') {
                const functionDeclaration = buildGeminiFunctionDeclaration(tool.function);
                if (functionDeclaration) {
                    functionDeclarations.push(functionDeclaration);
                }
            } else if (tool && tool[tool.type]) {
                switch (tool.type) {
                    case 'google_search':
                    case 'googleSearch':
                        customTools.push({ googleSearch: tool[tool.type] });
                        break;
                    case 'code_execution':
                    case 'codeExecution':
                        customTools.push({ codeExecution: tool[tool.type] });
                        break;
                    case 'url_context':
                    case 'urlContext':
                        customTools.push({ urlContext: tool[tool.type] });
                        break;
                    default:
                        customTools.push({ [tool.type]: tool[tool.type] });
                        break;
                }
            }
        }
    }

    const hasBuiltinSearch = customTools.some(t => Object.hasOwn(t, 'googleSearch'));
    const capabilityConflict = validateChatRequest({
        source: useVertexAi ? 'vertexai' : 'makersuite',
        model,
        requestImages,
        hasFunctionTools: functionDeclarations.length > 0,
        enableWebSearch,
        hasCustomBuiltinTools: customTools.length > 0,
        hasBuiltinSearch,
    });
    if (capabilityConflict) {
        emitCapabilityConflict(ctx, capabilityConflict, apiName);
        return;
    }

    function getGeminiBody() {
        if (!Array.isArray(generationConfig.stopSequences) || !generationConfig.stopSequences.length) {
            delete generationConfig.stopSequences;
        }

        if (caps.params.temperature === 'unsupported' || isGeminiHelium) {
            delete generationConfig.temperature;
            delete generationConfig.topP;
            delete generationConfig.topK;
            delete generationConfig.candidateCount;
        }
        if (caps.params.seed === 'unsupported') {
            delete generationConfig.seed;
        }

        // Foreground segment output limit for Gemini 4 Carbon / Argon
        const gemini4UnaryLimit = stream ? 65536 : 32768;
        if (/^gemini-4-(?:carbon|argon)(?:-|$)/i.test(normalizedModelId) && generationConfig.maxOutputTokens > gemini4UnaryLimit) {
            generationConfig.maxOutputTokens = gemini4UnaryLimit;
        }

        const enableImageModality = requestImages && caps.media.imageOutput !== 'unsupported';
        if (enableImageModality) {
            generationConfig.responseModalities = ['text', 'image'];
            const imageConfig = {};
            if (imageSize && caps.media.imageSize) {
                imageConfig.imageSize = imageSize;
            }
            if (aspectRatio) {
                imageConfig.aspectRatio = aspectRatio;
            }
            if (Object.keys(imageConfig).length > 0) {
                generationConfig.imageConfig = imageConfig;
            }
        }

        const useSystemPrompt = caps.systemMessage !== 'unsupported'
            && (!enableImageModality || caps.media.systemInstructionInImageMode !== false)
            && Boolean(body.use_sysprompt);

        const tools = [];
        const prompt = convertGooglePrompt(body.messages, model, useSystemPrompt, getPromptNames({ body }));
        const safetySettings = [...GEMINI_SAFETY, ...(useVertexAi ? VERTEX_SAFETY : [])];

        if (functionDeclarations.length > 0) {
            tools.push({ functionDeclarations });
        }
        if (customTools.length > 0) {
            tools.push(...customTools);
        }
        if (enableWebSearch && !hasBuiltinSearch) {
            tools.push({ googleSearch: {} });
        }

        if (caps.reasoning.mode === 'thinking_level' || caps.reasoning.mode === 'thinking_budget' || isGeminiHelium) {
            const reasoningToken = normalizeReasoningToken(reasoningEffort);
            const thinkingConfig = { includeThoughts: includeReasoning };

            if (isGeminiHelium && caps.reasoning.mode !== 'thinking_level' && caps.reasoning.mode !== 'thinking_budget') {
                const heliumLevelMap = {
                    off: 'LOW',
                    minimal: 'LOW',
                    low: 'LOW',
                    medium: 'MEDIUM',
                    high: 'HIGH',
                    xhigh: 'XHIGH',
                    max: 'XHIGH',
                };
                if (Object.hasOwn(heliumLevelMap, reasoningToken)) {
                    thinkingConfig.thinkingLevel = heliumLevelMap[reasoningToken];
                }
            } else if (reasoningToken === 'off') {
                if (caps.reasoning.canDisable) {
                    if (caps.reasoning.mode === 'thinking_level') {
                        const offLevel = resolveReasoningEffort('off', caps);
                        if (typeof offLevel === 'string' && offLevel.length > 0) {
                            thinkingConfig.thinkingLevel = isGemini4 ? offLevel.toUpperCase() : offLevel;
                        }
                    } else if (caps.reasoning.offBehavior === 'budget_zero') {
                        thinkingConfig.thinkingBudget = 0;
                    }
                }
            } else {
                const thinkingBudget = calculateGoogleBudgetTokens(generationConfig.maxOutputTokens, reasoningToken, model);
                if (typeof thinkingBudget === 'number' && Number.isInteger(thinkingBudget)) {
                    thinkingConfig.thinkingBudget = thinkingBudget;
                }
                if (typeof thinkingBudget === 'string' && thinkingBudget.length > 0) {
                    thinkingConfig.thinkingLevel = isGemini4 ? thinkingBudget.toUpperCase() : thinkingBudget;
                }
            }

            // Vertex doesn't allow mixing disabled thinking with includeThoughts
            if (useVertexAi && thinkingConfig.thinkingBudget === 0 && thinkingConfig.includeThoughts) {
                console.info('Thinking budget is 0, but includeThoughts is true. Thoughts will not be included in the response.');
                thinkingConfig.includeThoughts = false;
            }

            generationConfig.thinkingConfig = thinkingConfig;
        }

        let requestBody = {
            contents: prompt.contents,
            safetySettings: safetySettings,
            generationConfig: generationConfig,
        };

        if (useSystemPrompt && Array.isArray(prompt.system_instruction.parts) && prompt.system_instruction.parts.length) {
            requestBody.systemInstruction = prompt.system_instruction;
        }

        if (tools.length) {
            requestBody.tools = tools;

            const hasFunctionDeclarations = tools.some(tool => Array.isArray(tool.functionDeclarations) && tool.functionDeclarations.length > 0);
            // Built-in tools (Google Search grounding, code execution, URL context)
            // sent next to function declarations trigger the Gemini tool-combination
            // path on the Developer API, which only runs when server-side invocations
            // are echoed back. Vertex AI rejects this field.
            const hasBuiltinTools = customTools.length > 0 || (enableWebSearch && !hasBuiltinSearch);
            const needsServerSideToolInvocations = !useVertexAi && hasFunctionDeclarations && hasBuiltinTools;
            let functionCallingConfig = hasFunctionDeclarations
                ? convertGeminiToolChoice(body.tool_choice)
                : null;

            if (needsServerSideToolInvocations && functionCallingConfig?.mode === 'AUTO') {
                // Tool combinations reject AUTO; VALIDATED is the supported mode.
                functionCallingConfig = { ...functionCallingConfig, mode: 'VALIDATED' };
            }

            if (hasFunctionDeclarations) {
                const preview = normalizeStreamingToolReplyConfig(ctx.streamingToolReply ?? body.luker_streaming_tool_reply);
                const toolChoicePermitsPreview = functionCallingConfig?.mode !== 'NONE'
                    && (!Array.isArray(functionCallingConfig?.allowedFunctionNames)
                        || functionCallingConfig.allowedFunctionNames.includes(preview?.name));
                if (stream && caps.tools.streamArguments === 'supported' && preview && toolChoicePermitsPreview) {
                    const declaration = functionDeclarations.find(fn => fn.name === preview.name);
                    const leafSchema = resolveSchemaPropertyAtPath(declaration?.parameters, preview.path);
                    if (isStringSchemaNode(leafSchema)) {
                        functionCallingConfig = {
                            ...(functionCallingConfig || { mode: needsServerSideToolInvocations ? 'VALIDATED' : 'AUTO' }),
                            streamFunctionCallArguments: true,
                        };
                    }
                }
            }

            if (functionCallingConfig || needsServerSideToolInvocations) {
                requestBody.toolConfig = {
                    ...(functionCallingConfig ? { functionCallingConfig } : {}),
                    ...(needsServerSideToolInvocations ? { includeServerSideToolInvocations: true } : {}),
                };
            }
        }

        return requestBody;
    }

    const requestBody = getGeminiBody();
    console.debug(`${apiName} request:`, requestBody);

    try {
        const apiVersion = getConfigValue('gemini.apiVersion', 'v1beta');
        const responseType = (stream ? 'streamGenerateContent' : 'generateContent');

        let url;
        let headers = {
            'Content-Type': 'application/json',
        };

        if (useVertexAi) {
            const projectPrefix = body.vertexai_express_project_id
                ? `/projects/${body.vertexai_express_project_id}/locations/${vertexRegion}`
                : '';

            if (authType === 'proxy') {
                // For proxy mode, use the preserved proxy URL with Authorization header
                url = `${apiUrl}/v1/publishers/google/models/${model}:${responseType}${stream ? '?alt=sse' : ''}`;
                headers['Authorization'] = authHeader;
            } else if (authType === 'keyless') {
                url = `${apiUrl}/v1${projectPrefix}/publishers/google/models/${model}:${responseType}${stream ? '?alt=sse' : ''}`;
            } else if (authType === 'express') {
                const keyParam = apiKey || authHeader.replace('Bearer ', '');
                if (endpointMode === 'base_url') {
                    url = `${apiUrl}/v1${projectPrefix}/publishers/google/models/${model}:${responseType}${stream ? '?alt=sse' : ''}`;
                    headers['x-goog-api-key'] = keyParam;
                } else {
                    url = `${apiUrl}/v1${projectPrefix}/publishers/google/models/${model}:${responseType}?key=${keyParam}${stream ? '&alt=sse' : ''}`;
                }
            } else if (authType === 'full') {
                // For Full mode (service account authentication), use project-specific URL
                let projectId = authProjectId;
                if (!projectId) {
                    const serviceAccountJson = ctx.secrets.read(SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT);
                    if (!serviceAccountJson) {
                        console.warn('Vertex AI Service Account JSON is missing.');
                        const err = createDispatchHttpError('Vertex AI Service Account JSON is missing', 400);
                        ctx.inspection.fail(err, 400);
                        ctx.emit.error(err);
                        return;
                    }

                    try {
                        const serviceAccount = JSON.parse(serviceAccountJson);
                        projectId = getProjectIdFromServiceAccount(serviceAccount);
                    } catch (error) {
                        console.error('Failed to extract project ID from Service Account JSON:', error);
                        const err = createDispatchHttpError('Failed to extract project ID from Service Account JSON', 400);
                        ctx.inspection.fail(err, 400);
                        ctx.emit.error(err);
                        return;
                    }
                }
                url = `${apiUrl}/v1/projects/${projectId}/locations/${vertexRegion}/publishers/google/models/${model}:${responseType}${stream ? '?alt=sse' : ''}`;
                headers['Authorization'] = authHeader;
            }
        } else {
            url = endpointMode === 'base_url' && !apiKey
                ? `${apiUrl}/${apiVersion}/models/${model}:${responseType}${stream ? '?alt=sse' : ''}`
                : `${apiUrl}/${apiVersion}/models/${model}:${responseType}?key=${apiKey}${stream ? '&alt=sse' : ''}`;
        }

        applyAdditionalParameters(requestBody, headers, body, { nestedBodyKey: 'generationConfig' });
        ctx.inspection.attach(url, resolveEffectiveApiKey(headers, apiKey || '', ['authorization', 'x-goog-api-key']), requestBody);
        const generateResponse = await ctx.fetch(url, {
            body: JSON.stringify(requestBody),
            method: 'POST',
            headers: headers,
            signal: ctx.signal,
        });

        await relayUpstreamResponse(ctx, generateResponse, {
            label: apiName,
            stream,
            completeInspection: true,
            logResponse: (json) => console.debug(`${apiName} response:`, util.inspect(json, { depth: 5, colors: true })),
        });
    } catch (error) {
        handleProviderDispatchError(ctx, error, apiName);
    }
}
