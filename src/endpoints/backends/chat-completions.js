/* eslint-disable dot-notation */
import express from 'express';
import rawFetch from 'node-fetch';
import { guardAbortedFetch } from '../../util/node-fetch.js';

const fetch = guardAbortedFetch(rawFetch);
import urlJoin from 'url-join';
import { CustomAuthError, redactCustomKey, resolveCustomAuth } from '../../custom-auth.js';

import {
    AIMLAPI_HEADERS,
    CHAT_COMPLETION_SOURCES,
    MINIMAX_ENDPOINT,
    OPENROUTER_HEADERS,
    SILICONFLOW_ENDPOINT,
    POLLINATIONS_ENDPOINT,
    ZAI_ENDPOINT,
} from '../../constants.js';
import {
    color,
    flattenSchema,
    getConfigValue,
    isValidHostLabel,
    mergeObjectWithYaml,
    trimTrailingSlash,
} from '../../util.js';
import { NANOGPT_HOST } from '../../nanogpt-host.js';
import { addClientNameHeaders } from '../../additional-headers.js';
import { normalizeProviderBaseUrl } from '../../util/base-url.js';
import {
    assertHttpUpstreamUrl,
    isInvalidUrlError,
    resolveEndpointMode,
    resolveReverseProxyUrl,
    resolveUpstreamEndpoint,
    resolveVertexBaseUrl,
} from '../../util/upstream-endpoint.js';
import { redactError, redactText, sanitizeUrl } from '../../util/redact.js';
import { createProxyBoundFetch, createRequestProxyAgent } from '../../request-proxy.js';
import {
    getPromptNames,
    postProcessPrompt,
    PROMPT_PROCESSING_TYPE,
    stripUnusedReplayFieldsForSource,
} from '../../prompt-converters.js';

import { SECRET_KEYS, SecretResolutionError, resolveRequestSecret } from '../secrets.js';
import {
    getTokenizerModel,
    getSentencepiceTokenizer,
    getTiktokenTokenizer,
    sentencepieceTokenizers,
    webTokenizers,
    getWebTokenizer,
} from '../tokenizers.js';
import { getVertexAIAuth } from '../google.js';
import {
    cancelDeliveryTaskForRequest,
    getDeliveryTaskForRequest,
    subscribeToTask,
} from '../../ws-delivery/task-store.js';
import {
    getActivePersistedTasks,
    getTaskDisplayText,
} from '../../luker-dispatch/chat-persistence.js';
import { createTextDispatchPipeline } from '../../luker-dispatch/text-pipeline.js';
import { runLukerDispatch } from '../../luker-dispatch/runner.js';
import { dispatchClaude } from '../../luker-dispatch/providers/chat-completions/claude.js';
import { dispatchAI21 } from '../../luker-dispatch/providers/chat-completions/ai21.js';
import { dispatchMakerSuite } from '../../luker-dispatch/providers/chat-completions/makersuite.js';
import { dispatchMistralAI } from '../../luker-dispatch/providers/chat-completions/mistralai.js';
import { dispatchCohere } from '../../luker-dispatch/providers/chat-completions/cohere.js';
import { dispatchDeepSeek } from '../../luker-dispatch/providers/chat-completions/deepseek.js';
import { dispatchXai } from '../../luker-dispatch/providers/chat-completions/xai.js';
import { dispatchAimlapi } from '../../luker-dispatch/providers/chat-completions/aimlapi.js';
import { dispatchChutes } from '../../luker-dispatch/providers/chat-completions/chutes.js';
import { dispatchMinimax } from '../../luker-dispatch/providers/chat-completions/minimax.js';
import { dispatchElectronHub } from '../../luker-dispatch/providers/chat-completions/electronhub.js';
import { dispatchAzureOpenAI } from '../../luker-dispatch/providers/chat-completions/azure-openai.js';
import { dispatchOpenAICompatible } from '../../luker-dispatch/providers/chat-completions/openai-compatible.js';
import { dispatchOpenAIResponses } from '../../luker-dispatch/providers/chat-completions/openai-responses.js';
import { fetchGoogleModels, GoogleModelsHttpError } from './google-models.js';
import { buildVertexModelsUrl, fetchVertexModels, getVertexModelsHost, VertexModelsHttpError } from './vertex-models.js';
import { normalizeVertexRegion } from '../vertex-host.js';
import {
    MAX_MODEL_LIST_BYTES,
    ProbeError,
    assertSavedSecretAllowedForUrl,
    classifyProbeError,
    createTransientProbeProxyFetch,
    discardResponseBody,
    isAbortError,
    mapUpstreamHttpStatusToProbeError,
    parseDraftProbeAuth,
    readProbeJsonResponse,
    resolveAlternateTargetUrl,
} from './model-list-probe-utils.js';

const API_OPENAI = 'https://api.openai.com/v1';
const API_CLAUDE = 'https://api.anthropic.com/v1';
const API_MISTRAL = 'https://api.mistral.ai/v1';
const API_COHERE_V1 = 'https://api.cohere.ai/v1';
const API_GROQ = 'https://api.groq.com/openai/v1';
const API_MAKERSUITE = 'https://generativelanguage.googleapis.com';
const API_CHUTES = 'https://llm.chutes.ai/v1';
const API_ELECTRONHUB = 'https://api.electronhub.ai/v1';
const API_NANOGPT = `${NANOGPT_HOST}/api/v1`;
const API_DEEPSEEK = 'https://api.deepseek.com/beta';
const API_XAI = 'https://api.x.ai/v1';
const API_AIMLAPI = 'https://api.aimlapi.com/v1';
const API_MOONSHOT = 'https://api.moonshot.ai/v1';
const API_ZAI_COMMON = 'https://api.z.ai/api/paas/v4';
const API_ZAI_CODING = 'https://api.z.ai/api/coding/paas/v4';
const API_MINIMAX = 'https://api.minimax.io/v1';
const API_MINIMAX_CN = 'https://api.minimaxi.com/v1';
const API_PERPLEXITY = 'https://api.perplexity.ai';
const API_AI21 = 'https://api.ai21.com/studio/v1';
const API_SILICONFLOW = 'https://api.siliconflow.com/v1';
const API_SILICONFLOW_CN = 'https://api.siliconflow.cn/v1';
const API_WORKERS_AI = 'https://api.cloudflare.com/client/v4/accounts';

export const router = express.Router();

router.post('/jobs/status', async function (request, response) {
    try {
        const jobId = String(request.body?.id || '');
        if (!jobId) {
            return response.sendStatus(400);
        }

        const job = getDeliveryTaskForRequest(request, jobId);
        if (!job) {
            return response.sendStatus(404);
        }

        return response.send({
            id: job.id,
            status: job.status,
            text: getTaskDisplayText(job),
            last_seq: job.lastSeq,
            persisted: Boolean(job.persisted),
            error: job.error || '',
            created_at: job.createdAt,
            updated_at: job.updatedAt,
            finished_at: job.finishedAt || null,
        });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/jobs/events', async function (request, response) {
    try {
        const jobId = String(request.body?.id || '');
        const afterSeq = Math.max(0, Number(request.body?.after_seq) || 0);
        if (!jobId) {
            return response.sendStatus(400);
        }

        const job = getDeliveryTaskForRequest(request, jobId);
        if (!job) {
            return response.sendStatus(404);
        }

        const events = Array.isArray(job.events)
            ? job.events.filter(event => Number(event.seq) > afterSeq)
            : [];

        return response.send({
            id: job.id,
            status: job.status,
            text: getTaskDisplayText(job),
            last_seq: job.lastSeq,
            persisted: Boolean(job.persisted),
            events: events,
            error: job.error || '',
        });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/jobs/active', async function (request, response) {
    try {
        const jobs = getActivePersistedTasks(request, request.body?.persist_target);
        return response.send({ jobs });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

/**
 * SSE stream for an in-flight generation job. GET so EventSource can subscribe.
 * Emits replay events past `after_seq` (catch-up), then live `data:` frames
 * as the upstream LLM delivers them, plus typed `status` frames on state
 * changes. Closes the connection when the job reaches a terminal status.
 *
 * Replaces the FE-side 1Hz poll on /jobs/status with a single long-lived
 * connection, so recovery UI updates at the same cadence the original
 * client would have seen during streaming.
 */
router.get('/jobs/events-stream', function (request, response) {
    try {
        const jobId = String(request.query?.id || '');
        const afterSeq = Math.max(0, Number(request.query?.after_seq) || 0);
        if (!jobId) {
            response.sendStatus(400);
            return;
        }

        const job = getDeliveryTaskForRequest(request, jobId);
        if (!job) {
            response.sendStatus(404);
            return;
        }

        response.set({
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        response.flushHeaders?.();

        const writeFrame = (eventName, payload) => {
            if (response.writableEnded) return false;
            try {
                if (eventName) response.write(`event: ${eventName}\n`);
                response.write(`data: ${JSON.stringify(payload)}\n\n`);
                return true;
            } catch {
                return false;
            }
        };

        // Catch-up: replay buffered events the client hasn't seen yet.
        const replayEvents = Array.isArray(job.events)
            ? job.events.filter(event => Number(event.seq) > afterSeq)
            : [];
        for (const event of replayEvents) {
            if (!writeFrame('event', event)) break;
        }

        // Initial status snapshot so the client immediately has full text + status.
        writeFrame('status', {
            status: job.status,
            text: getTaskDisplayText(job),
            last_seq: job.lastSeq,
            error: job.error || '',
            finished_at: job.finishedAt || null,
        });

        const terminalStatuses = new Set(['completed', 'failed', 'cancelled']);
        if (terminalStatuses.has(String(job.status || ''))) {
            try { response.end(); } catch { /* already closed */ }
            return;
        }

        let unsubscribed = false;
        const unsubscribe = subscribeToTask(jobId, (payload) => {
            if (unsubscribed) return;
            if (payload?.type === 'status') {
                writeFrame('status', payload);
                if (terminalStatuses.has(String(payload.status || ''))) {
                    unsubscribed = true;
                    unsubscribe();
                    try { response.end(); } catch { /* already closed */ }
                }
            } else if (payload?.type === 'event') {
                writeFrame('event', payload.entry);
            }
        });

        const cleanup = () => {
            if (!unsubscribed) {
                unsubscribed = true;
                unsubscribe();
            }
        };
        request.on('aborted', cleanup);
        request.on('close', cleanup);
        response.on('close', cleanup);
    } catch (error) {
        console.error(error);
        try { response.sendStatus(500); } catch { /* response may be partially written */ }
    }
});

router.post('/jobs/cancel', async function (request, response) {
    try {
        const result = await cancelDeliveryTaskForRequest(request, request.body?.id, 'Cancelled by user');
        if (!result.ok) {
            return response.status(result.status).send({ error: { message: result.message } });
        }
        return response.send({
            id: result.job?.id || '',
            status: result.job?.status || '',
            cancelled: Boolean(result.cancelled),
            persisted: Boolean(result.job?.persisted),
        });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

const PROBE_URL_FIELDS = ['reverse_proxy', 'base_url', 'custom_url', 'responses_url', 'azure_base_url'];

async function resolveStatusApiKey(request, secretKey, {
    isDraftProbe,
    draftApiKey,
    draftNoAuth = false,
    endpointMode = 'official',
    targetUrl = '',
    alternateTargetUrl = '',
    officialOrigin = '',
} = {}) {
    if (isDraftProbe && draftNoAuth) {
        return '';
    }
    if (isDraftProbe && draftApiKey) {
        return draftApiKey;
    }
    if (endpointMode === 'reverse_proxy') {
        return typeof request.body.proxy_password === 'string' ? request.body.proxy_password : '';
    }
    if (isDraftProbe && targetUrl) {
        await assertSavedSecretAllowedForUrl(request, {
            targetUrl,
            alternateTargetUrl,
            officialOrigin,
            mode: 'cc',
        });
    }
    const resolvedSecret = secretKey ? resolveRequestSecret(request, secretKey) : '';
    if (!isDraftProbe && resolvedSecret && targetUrl) {
        await assertSavedSecretAllowedForUrl(request, {
            targetUrl,
            alternateTargetUrl,
            officialOrigin,
            mode: 'cc',
        });
    }
    return resolvedSecret;
}

function resolveStatusEndpoint(sourceKey, body, defaultUrl) {
    const ep = resolveEndpointMode(body);
    let apiUrl = defaultUrl;
    if (ep.mode === 'reverse_proxy') {
        try {
            apiUrl = resolveReverseProxyUrl(sourceKey, ep.rawUrl);
        } catch (error) {
            if (isInvalidUrlError(error)) {
                throw new ProbeError(400, 'invalid_url', error.message);
            }
            throw error;
        }
    } else if (ep.mode === 'base_url') {
        try {
            assertHttpUpstreamUrl(ep.rawUrl, 'Base URL');
            apiUrl = normalizeProviderBaseUrl(sourceKey, ep.rawUrl);
        } catch (error) {
            if (isInvalidUrlError(error)) {
                throw new ProbeError(400, 'invalid_url', error.message);
            }
            throw error;
        }
    }
    return { ...ep, apiUrl };
}

function resolveStatusVertexBaseUrl(body, region) {
    try {
        const resolved = resolveVertexBaseUrl(body, region, getVertexModelsHost);
        if (resolved.mode === 'base_url') {
            assertHttpUpstreamUrl(resolved.rawUrl, 'Base URL');
        }
        return resolved;
    } catch (error) {
        if (isInvalidUrlError(error)) {
            throw new ProbeError(400, 'invalid_url', error.message);
        }
        throw error;
    }
}

function applyVertexModelsAuth({ mode, origin, region, auth }) {
    /** @type {Record<string, string>} */
    const headers = {};
    const baseUrl = buildVertexModelsUrl({ region, origin });

    if (auth.authType === 'proxy') {
        headers['Authorization'] = auth.authHeader;
        return { modelsUrl: baseUrl, headers };
    }
    if (auth.authType === 'keyless') {
        return { modelsUrl: baseUrl, headers };
    }
    if (auth.authType === 'express') {
        const keyParam = auth.apiKey || auth.authHeader.replace('Bearer ', '');
        if (mode === 'base_url') {
            headers['x-goog-api-key'] = keyParam;
            return { modelsUrl: baseUrl, headers };
        }
        const urlObj = new URL(baseUrl);
        urlObj.searchParams.set('key', keyParam);
        return { modelsUrl: urlObj.toString(), headers };
    }
    headers['Authorization'] = auth.authHeader;
    return { modelsUrl: baseUrl, headers };
}

function normalizeCommonModelsResponse(source, data) {
    if (source === CHAT_COMPLETION_SOURCES.POLLINATIONS && Array.isArray(data)) {
        return { data: data.map(model => ({ id: model.name, ...model })) };
    }
    if (source === CHAT_COMPLETION_SOURCES.CHUTES && Array.isArray(data?.data)) {
        data.data = data.data
            .filter(model => model?.id)
            .map(model => {
                if (model.pricing?.prompt !== undefined && model.pricing?.completion !== undefined) {
                    return {
                        ...model,
                        pricing: {
                            ...model.pricing,
                            input: model.pricing.prompt,
                            output: model.pricing.completion,
                        },
                    };
                }
                return model;
            });
    }
    if (source === CHAT_COMPLETION_SOURCES.COHERE && Array.isArray(data?.models)) {
        data.data = data.models.map(model => ({ id: model.name, ...model }));
    }
    return data;
}

router.post('/status', async function (request, statusResponse) {
    const isDraftProbe = request.body?.draft_probe === true;
    const abortController = new AbortController();
    const onResponseClose = () => {
        if (!statusResponse.writableEnded) {
            abortController.abort();
        }
    };
    statusResponse.on('close', onResponseClose);
    let proxyCleanup = () => {};
    let customAuth;

    try {
        if (!request.body) {
            if (isDraftProbe) {
                return statusResponse.status(400).json({ error: true, code: 'invalid_request', message: 'Request body is required.' });
            }
            return statusResponse.sendStatus(400);
        }

        customAuth = request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.CUSTOM
            ? resolveCustomAuth(request.user.directories, request.body) : undefined;

        const { draftApiKey, draftNoAuth } = parseDraftProbeAuth(request, PROBE_URL_FIELDS);
        const byteBudget = isDraftProbe ? { remaining: MAX_MODEL_LIST_BYTES } : null;
        const resolveProbeApiKey = (secretKey, options = {}) => resolveStatusApiKey(request, secretKey, {
            isDraftProbe,
            draftApiKey,
            draftNoAuth,
            ...options,
        });

        let fetchImpl = fetch;
        if (isDraftProbe) {
            const proxyBound = createTransientProbeProxyFetch(fetch, request.body.network_proxy);
            fetchImpl = proxyBound.fetchImpl;
            proxyCleanup = proxyBound.cleanup;
        } else {
            try {
                fetchImpl = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body.network_proxy));
            } catch (error) {
                return statusResponse.status(400).send({ error: true, message: error.message });
            }
        }

        const source = request.body.chat_completion_source;
        let apiUrl = '';
        let apiKey = '';
        let headers = {};
        let queryParams = {};
        let hasCustomUrl = false;

        if (source === CHAT_COMPLETION_SOURCES.OPENAI) {
            const ep = resolveStatusEndpoint('openai', request.body, API_OPENAI);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.OPENAI, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: 'https://api.openai.com',
            });
            headers = {};
        } else if (source === CHAT_COMPLETION_SOURCES.OPENROUTER) {
            const ep = resolveStatusEndpoint('openrouter', request.body, 'https://openrouter.ai/api/v1');
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.OPENROUTER, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: 'https://openrouter.ai',
            });
            // OpenRouter needs to pass the Referer and X-Title: https://openrouter.ai/docs#requests
            headers = { ...OPENROUTER_HEADERS };
        } else if (source === CHAT_COMPLETION_SOURCES.MISTRALAI) {
            const ep = resolveStatusEndpoint('mistralai', request.body, API_MISTRAL);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.MISTRALAI, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: 'https://api.mistral.ai',
            });
            headers = {};
        } else if (source === CHAT_COMPLETION_SOURCES.OPENAI_RESPONSES) {
            const customUrl = String(request.body.responses_url || '').trim();
            hasCustomUrl = Boolean(customUrl);
            apiUrl = normalizeProviderBaseUrl('openai_responses', customUrl || 'https://api.openai.com/v1');
            apiKey = await resolveProbeApiKey(SECRET_KEYS.OPENAI_RESPONSES, {
                endpointMode: 'official',
                targetUrl: customUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(customUrl, apiUrl),
                officialOrigin: 'https://api.openai.com',
            });
            headers = {};
            mergeObjectWithYaml(headers, request.body.custom_include_headers);
        } else if (source === CHAT_COMPLETION_SOURCES.CUSTOM) {
            const customUrl = String(request.body.custom_url || '').trim();
            if (isDraftProbe && !customUrl) {
                throw new ProbeError(400, 'invalid_request', 'Custom endpoint URL is required.');
            }
            if (customAuth) {
                apiUrl = customAuth.endpoint;
                apiKey = customAuth.key;
                hasCustomUrl = Boolean(apiUrl);
            } else {
                hasCustomUrl = Boolean(customUrl);
                apiUrl = normalizeProviderBaseUrl('custom', customUrl);
                apiKey = await resolveProbeApiKey(SECRET_KEYS.CUSTOM, {
                    endpointMode: 'official',
                    targetUrl: customUrl || apiUrl,
                    alternateTargetUrl: resolveAlternateTargetUrl(customUrl, apiUrl),
                    officialOrigin: '',
                });
            }
            headers = {};
            mergeObjectWithYaml(headers, request.body.custom_include_headers);
            addClientNameHeaders(headers);
        } else if (source === CHAT_COMPLETION_SOURCES.COHERE) {
            const ep = resolveStatusEndpoint('cohere', request.body, API_COHERE_V1);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.mode === 'base_url' ? ep.apiUrl.replace(/\/v2$/, '/v1') : ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.COHERE, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: ['https://api.cohere.ai', 'https://api.cohere.com'],
            });
            headers = {};
        } else if (source === CHAT_COMPLETION_SOURCES.CHUTES) {
            const ep = resolveStatusEndpoint('chutes', request.body, API_CHUTES);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.CHUTES, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: ['https://llm.chutes.ai', 'https://api.chutes.ai'],
            });
            headers = {};
        } else if (source === CHAT_COMPLETION_SOURCES.ELECTRONHUB) {
            const ep = resolveStatusEndpoint('electronhub', request.body, API_ELECTRONHUB);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.ELECTRONHUB, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: 'https://api.electronhub.ai',
            });
            headers = {};
        } else if (source === CHAT_COMPLETION_SOURCES.NANOGPT) {
            const ep = resolveStatusEndpoint('nanogpt', request.body, API_NANOGPT);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.NANOGPT, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: ['https://nano-gpt.com', 'https://api.nano-gpt.com'],
            });
            headers = {};
            if (!ep.hasCustomUrl) {
                queryParams = { detailed: true };
            }
        } else if (source === CHAT_COMPLETION_SOURCES.DEEPSEEK) {
            const ep = resolveStatusEndpoint('deepseek', request.body, API_DEEPSEEK.replace('/beta', ''));
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.DEEPSEEK, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: 'https://api.deepseek.com',
            });
            headers = {};
            mergeObjectWithYaml(headers, request.body.custom_include_headers);
        } else if (source === CHAT_COMPLETION_SOURCES.XAI) {
            const ep = resolveStatusEndpoint('xai', request.body, API_XAI);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.XAI, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: 'https://api.x.ai',
            });
            headers = {};
        } else if (source === CHAT_COMPLETION_SOURCES.AIMLAPI) {
            const ep = resolveStatusEndpoint('aimlapi', request.body, API_AIMLAPI);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.AIMLAPI, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: 'https://api.aimlapi.com',
            });
            headers = { ...AIMLAPI_HEADERS };
        } else if (source === CHAT_COMPLETION_SOURCES.POLLINATIONS) {
            const isAnonymous = request.body.pollinations_endpoint === POLLINATIONS_ENDPOINT.ANONYMOUS;
            const ep = resolveStatusEndpoint('pollinations', request.body, 'https://gen.pollinations.ai/text');
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            if (ep.hasCustomUrl) {
                apiKey = await resolveProbeApiKey(SECRET_KEYS.POLLINATIONS, {
                    endpointMode: ep.mode,
                    targetUrl: ep.rawUrl || apiUrl,
                    alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                    officialOrigin: 'https://gen.pollinations.ai',
                });
            } else {
                apiKey = isDraftProbe && draftNoAuth
                    ? ''
                    : (isDraftProbe && draftApiKey
                        ? draftApiKey
                        : (isAnonymous ? 'anonymous' : resolveRequestSecret(request, SECRET_KEYS.POLLINATIONS)));
            }
            headers = {};
        } else if (source === CHAT_COMPLETION_SOURCES.GROQ) {
            const ep = resolveStatusEndpoint('groq', request.body, API_GROQ);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.GROQ, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: 'https://api.groq.com',
            });
            headers = {};
        } else if (source === CHAT_COMPLETION_SOURCES.ZAI) {
            const defaultApiUrl = request.body.zai_endpoint === ZAI_ENDPOINT.CODING
                ? API_ZAI_CODING : API_ZAI_COMMON;
            const ep = resolveStatusEndpoint('zai', request.body, defaultApiUrl);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.ZAI, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: ['https://api.z.ai', 'https://open.bigmodel.cn'],
            });
            headers = { 'Accept-Language': 'en-US,en' };
        } else if (source === CHAT_COMPLETION_SOURCES.MINIMAX && resolveEndpointMode(request.body).hasCustomUrl) {
            const defaultApiUrl = request.body.minimax_endpoint === MINIMAX_ENDPOINT.CN
                ? API_MINIMAX_CN : API_MINIMAX;
            const ep = resolveStatusEndpoint('minimax', request.body, defaultApiUrl);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.MINIMAX, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: ['https://api.minimax.io', 'https://api.minimaxi.com'],
            });
            headers = {};
        } else if (source === CHAT_COMPLETION_SOURCES.PERPLEXITY && resolveEndpointMode(request.body).hasCustomUrl) {
            const ep = resolveStatusEndpoint('perplexity', request.body, API_PERPLEXITY);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.PERPLEXITY, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: 'https://api.perplexity.ai',
            });
            headers = {};
        } else if (source === CHAT_COMPLETION_SOURCES.AI21 && resolveEndpointMode(request.body).hasCustomUrl) {
            const ep = resolveStatusEndpoint('ai21', request.body, API_AI21);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.AI21, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: 'https://api.ai21.com',
            });
            headers = {};
        } else if (source === CHAT_COMPLETION_SOURCES.MOONSHOT) {
            const ep = resolveStatusEndpoint('moonshot', request.body, API_MOONSHOT);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.MOONSHOT, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: 'https://api.moonshot.ai',
            });
            headers = {};
        } else if (source === CHAT_COMPLETION_SOURCES.FIREWORKS) {
            const ep = resolveStatusEndpoint('fireworks', request.body, '');
            if (ep.hasCustomUrl) {
                hasCustomUrl = ep.hasCustomUrl;
                apiUrl = ep.apiUrl;
                apiKey = await resolveProbeApiKey(SECRET_KEYS.FIREWORKS, {
                    endpointMode: ep.mode,
                    targetUrl: ep.rawUrl || apiUrl,
                    alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                    officialOrigin: 'https://api.fireworks.ai',
                });
                headers = {};
            } else {
                const modelsUrl = 'https://api.fireworks.ai/v1/accounts/fireworks/models?filter=supports_serverless%3Dtrue&pageSize=200';
                apiKey = await resolveProbeApiKey(SECRET_KEYS.FIREWORKS, {
                    targetUrl: modelsUrl,
                    officialOrigin: 'https://api.fireworks.ai',
                });
                if (isDraftProbe && !apiKey) {
                    throw new ProbeError(400, 'missing_api_key', 'Fireworks API key is missing.');
                }

                const mapFireworksModels = (data) => {
                    const models = Array.isArray(data?.models)
                        ? data.models
                            .filter(m => m?.contextLength > 0 && m?.kind !== 'EMBEDDING_MODEL')
                            .map(m => ({
                                id: m.name,
                                name: m.displayName,
                                context_length: m.contextLength,
                                supports_tools: m.supportsTools,
                                supports_image_input: m.supportsImageInput,
                            }))
                        : [];

                    // Add router versions (fast, ultrafast) for models that have them
                    const routerVariants = {
                        fast: {
                            'accounts/fireworks/models/glm-5p2': 'accounts/fireworks/routers/glm-5p2-fast',
                            'accounts/fireworks/models/kimi-k2p6': 'accounts/fireworks/routers/kimi-k2p6-fast',
                            'accounts/fireworks/models/kimi-k2p7-code': 'accounts/fireworks/routers/kimi-k2p7-code-fast',
                            'accounts/fireworks/models/glm-5p3': 'accounts/fireworks/routers/glm-5p3-fast',
                            'accounts/fireworks/models/kimi-k3': 'accounts/fireworks/routers/kimi-k3-fast',
                        },
                        ultrafast: {
                            'accounts/fireworks/models/deepseek-v4p1-flash-1017': 'accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast',
                            'accounts/fireworks/models/kimi-k3p1-pro': 'accounts/fireworks/routers/kimi-k3p1-pro-ultrafast',
                        },
                    };
                    for (const [variant, routers] of Object.entries(routerVariants)) {
                        for (const [standardId, routerId] of Object.entries(routers)) {
                            const standard = models.find(m => m.id === standardId);
                            if (standard) {
                                models.push({
                                    ...standard,
                                    id: routerId,
                                    name: `${standard.name} (${variant})`,
                                });
                            }
                        }
                    }
                    return models;
                };

                if (isDraftProbe) {
                    const response = await fetchImpl(modelsUrl, {
                        method: 'GET',
                        headers: {
                            'Authorization': 'Bearer ' + apiKey,
                            ...headers,
                        },
                        redirect: 'manual',
                        signal: abortController.signal,
                    });
                    const data = await readProbeJsonResponse(response, byteBudget, abortController.signal);
                    const models = mapFireworksModels(data);
                    console.debug('Available Fireworks models:', models.map(m => m.id));
                    return statusResponse.send({ data: models });
                }

                try {
                    const response = await fetchImpl(modelsUrl, {
                        method: 'GET',
                        headers: {
                            'Authorization': 'Bearer ' + apiKey,
                            ...headers,
                        },
                    });

                    if (response.ok) {
                        /** @type {any} */
                        const data = await response.json();
                        const models = mapFireworksModels(data);
                        console.debug('Available Fireworks models:', models.map(m => m.id));
                        return statusResponse.send({ data: models });
                    } else {
                        console.warn('Fireworks models endpoint failed:', response.status, response.statusText);
                        return statusResponse.send({ error: true, data: { data: [] } });
                    }
                } catch (error) {
                    console.error('Error fetching Fireworks models:', redactError(error));
                    return statusResponse.send({ error: true, data: { data: [] } });
                }
            }
        } else if (source === CHAT_COMPLETION_SOURCES.CLAUDE) {
            const ep = resolveStatusEndpoint('claude', request.body, API_CLAUDE);
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.CLAUDE, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: 'https://api.anthropic.com',
            });
            headers = {};
            mergeObjectWithYaml(headers, request.body.custom_include_headers);

            if (!apiKey && !ep.hasCustomUrl) {
                if (isDraftProbe) {
                    throw new ProbeError(400, 'missing_api_key', 'Claude API key is missing.');
                }
                console.warn('Claude API key is missing.');
                return statusResponse.status(400).send({ error: true });
            }

            const claudeModelsUrl = `${trimTrailingSlash(apiUrl)}/models`;
            const claudeHeaders = {
                'anthropic-version': '2023-06-01',
                ...(apiKey ? { 'x-api-key': apiKey } : {}),
                ...headers,
            };

            if (isDraftProbe) {
                const response = await fetchImpl(claudeModelsUrl, {
                    method: 'GET',
                    headers: claudeHeaders,
                    redirect: 'manual',
                    signal: abortController.signal,
                });
                const data = await readProbeJsonResponse(response, byteBudget, abortController.signal);
                const models = (Array.isArray(data?.data) ? data.data : [])
                    .map(model => ({ id: String(model?.id || '').trim() }))
                    .filter(model => model.id.length > 0);
                console.info('Available Claude models:', models.map(m => m.id));
                return statusResponse.send({ data: models });
            }

            try {
                const response = await fetchImpl(claudeModelsUrl, {
                    method: 'GET',
                    headers: claudeHeaders,
                });

                if (response.ok) {
                    /** @type {any} */
                    const data = await response.json();
                    const models = (Array.isArray(data?.data) ? data.data : [])
                        .map(model => ({ id: String(model?.id || '').trim() }))
                        .filter(model => model.id.length > 0);

                    console.info('Available Claude models:', models.map(m => m.id));
                    return statusResponse.send({ data: models });
                }

                console.warn('Claude models endpoint failed:', response.status, response.statusText);
                return statusResponse.send({ error: true, bypass: true, data: { data: [] } });
            } catch (error) {
                console.error('Error fetching Claude models:', redactError(error));
                return statusResponse.send({ error: true, bypass: true, data: { data: [] } });
            }
        } else if (source === CHAT_COMPLETION_SOURCES.VERTEXAI) {
            if (isDraftProbe) {
                let region;
                try {
                    const normalized = normalizeVertexRegion(request.body.vertexai_region);
                    region = normalized || 'us-central1';
                } catch {
                    throw new ProbeError(400, 'invalid_request', 'Invalid Vertex AI region.');
                }
                const { mode, origin, rawUrl } = resolveStatusVertexBaseUrl(request.body, region);
                let modelsUrl;
                /** @type {Record<string, string>} */
                let modelHeaders = {};
                if (draftNoAuth) {
                    if (mode === 'official') {
                        throw new ProbeError(400, 'missing_api_key', 'Vertex AI authentication is missing.');
                    }
                    modelsUrl = buildVertexModelsUrl({ region, origin });
                } else if (draftApiKey) {
                    const baseUrl = buildVertexModelsUrl({ region, origin });
                    if (mode === 'reverse_proxy') {
                        modelsUrl = baseUrl;
                        modelHeaders['Authorization'] = `Bearer ${draftApiKey}`;
                    } else if (mode === 'base_url') {
                        modelsUrl = baseUrl;
                        modelHeaders['x-goog-api-key'] = draftApiKey;
                    } else {
                        const urlObj = new URL(baseUrl);
                        urlObj.searchParams.set('key', draftApiKey);
                        modelsUrl = urlObj.toString();
                    }
                } else {
                    if (mode === 'base_url') {
                        await assertSavedSecretAllowedForUrl(request, {
                            targetUrl: rawUrl,
                            officialOrigin: getVertexModelsHost(region),
                            mode: 'cc',
                        });
                    }
                    let auth;
                    try {
                        auth = await getVertexAIAuth(request, { signal: abortController.signal });
                    } catch (err) {
                        if (abortController.signal.aborted || isAbortError(err)) {
                            throw err;
                        }
                        if (err instanceof SecretResolutionError) {
                            throw new ProbeError(err.status, err.code, err.message);
                        }
                        throw new ProbeError(400, 'missing_api_key', redactText(err?.message || 'Vertex AI authentication is missing.'));
                    }
                    ({ modelsUrl, headers: modelHeaders } = applyVertexModelsAuth({ mode, origin, region, auth }));
                }
                const models = await fetchVertexModels(modelsUrl, {
                    headers: modelHeaders,
                    fetchImpl,
                    signal: abortController.signal,
                    redirect: 'manual',
                    byteBudget,
                });
                console.info('Available Vertex AI models:', models.map(m => m.id));
                return statusResponse.send({ data: models });
            }

            const region = String(request.body.vertexai_region || 'us-central1');
            try {
                if (!isValidHostLabel(region)) {
                    throw new Error('Vertex AI region is not valid.');
                }
                const { mode, origin, rawUrl } = resolveStatusVertexBaseUrl(request.body, region);
                if (mode === 'base_url') {
                    const authMode = request.body.vertexai_auth_mode || 'express';
                    const secretKey = authMode === 'full'
                        ? SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT
                        : SECRET_KEYS.VERTEXAI;
                    const savedSecret = resolveRequestSecret(request, secretKey);
                    if (savedSecret) {
                        await assertSavedSecretAllowedForUrl(request, {
                            targetUrl: rawUrl,
                            officialOrigin: getVertexModelsHost(region),
                            mode: 'cc',
                        });
                    }
                }
                const auth = await getVertexAIAuth(request);
                const { modelsUrl, headers: modelHeaders } = applyVertexModelsAuth({ mode, origin, region, auth });

                const models = await fetchVertexModels(modelsUrl, { headers: modelHeaders, fetchImpl });
                console.info('Available Vertex AI models:', models.map(m => m.id));
                return statusResponse.send({ data: models });
            } catch (error) {
                if (error instanceof ProbeError || error instanceof SecretResolutionError) {
                    throw error;
                }
                if (error instanceof VertexModelsHttpError) {
                    console.warn('Vertex AI models endpoint failed:', error.status, error.statusText);
                    return statusResponse.send({ error: true, bypass: true, data: { data: [] } });
                }

                console.error('Error fetching Vertex AI models:', redactError(error));
                return statusResponse.send({ error: true, bypass: true, data: { data: [] } });
            }
        } else if (source === CHAT_COMPLETION_SOURCES.MAKERSUITE) {
            const ep = resolveStatusEndpoint('makersuite', request.body, API_MAKERSUITE);
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.MAKERSUITE, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                officialOrigin: API_MAKERSUITE,
            });
            const apiVersion = getConfigValue('gemini.apiVersion', 'v1beta');

            if (!apiKey && !ep.hasCustomUrl) {
                if (isDraftProbe) {
                    throw new ProbeError(400, 'missing_api_key', 'Google AI Studio API key is missing.');
                }
                console.warn('Google AI Studio API key is missing.');
                return statusResponse.status(400).send({ error: true });
            }

            if (isDraftProbe) {
                const modelsUrlObj = new URL(`${apiUrl}/${apiVersion}/models`);
                if (apiKey || ep.mode === 'official' || (ep.mode === 'reverse_proxy' && !draftNoAuth)) {
                    modelsUrlObj.searchParams.set('key', apiKey);
                }
                const models = await fetchGoogleModels(modelsUrlObj.toString(), fetchImpl, {
                    signal: abortController.signal,
                    redirect: 'manual',
                    byteBudget,
                });
                console.info('Available Google AI Studio models:', models.map(m => m.id));
                return statusResponse.send({ data: models });
            }

            const modelsUrl = ep.mode === 'base_url' && !apiKey
                ? `${apiUrl}/${apiVersion}/models`
                : `${apiUrl}/${apiVersion}/models?key=${encodeURIComponent(apiKey)}`;

            try {
                const models = await fetchGoogleModels(modelsUrl, fetchImpl);
                console.info('Available Google AI Studio models:', models.map(m => m.id));
                return statusResponse.send({ data: models });
            } catch (error) {
                if (error instanceof GoogleModelsHttpError) {
                    console.warn('Google AI Studio models endpoint failed:', error.status, error.statusText);
                    return statusResponse.send({ error: true, bypass: true, data: { data: [] } });
                }

                console.error('Error fetching Google AI Studio models:', redactError(error));
                return statusResponse.send({ error: true, bypass: true, data: { data: [] } });
            }
        } else if (source === CHAT_COMPLETION_SOURCES.AZURE_OPENAI) {
            const { azure_base_url, azure_deployment_name, azure_api_version } = request.body;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.AZURE_OPENAI, {
                targetUrl: String(azure_base_url || '').trim(),
                officialOrigin: '',
            });

            // 1) Validate configuration from the frontend
            if (!apiKey || !azure_base_url || !azure_deployment_name || !azure_api_version) {
                if (isDraftProbe) {
                    throw new ProbeError(400, 'invalid_request', 'Azure configuration is incomplete.');
                }
                console.warn('Azure OpenAI status check failed: missing config from frontend.');
                return statusResponse.status(400).send({ error: true, message: 'Azure configuration is incomplete.' });
            }
            // 2) Build URLs using the URL API for consistency and robustness.
            const modelsUrl = new URL('/openai/models', azure_base_url);
            modelsUrl.searchParams.set('api-version', azure_api_version);

            const chatUrl = new URL(`/openai/deployments/${azure_deployment_name}/chat/completions`, azure_base_url);
            chatUrl.searchParams.set('api-version', azure_api_version);

            if (isDraftProbe) {
                const apiConfigTest = await fetchImpl(modelsUrl, {
                    method: 'GET',
                    headers: { 'api-key': apiKey, 'Accept': 'application/json' },
                    redirect: 'manual',
                    signal: abortController.signal,
                });
                if (apiConfigTest.status >= 300 && apiConfigTest.status < 400) {
                    discardResponseBody(apiConfigTest);
                    throw mapUpstreamHttpStatusToProbeError(apiConfigTest.status, apiConfigTest.statusText);
                }
                if (!apiConfigTest.ok) {
                    discardResponseBody(apiConfigTest);
                    throw mapUpstreamHttpStatusToProbeError(apiConfigTest.status, apiConfigTest.statusText);
                }
                discardResponseBody(apiConfigTest);

                const modelPayload = {
                    messages: [{ role: 'user', content: 'Say word Hi' }],
                    stream: false,
                    max_completion_tokens: 5,
                };
                const modelRequest = await fetchImpl(chatUrl, {
                    method: 'POST',
                    headers: { 'api-key': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
                    body: JSON.stringify(modelPayload),
                    redirect: 'manual',
                    signal: abortController.signal,
                });
                const modelResponse = await readProbeJsonResponse(modelRequest, byteBudget, abortController.signal);
                const modelId = /** @type {any} */ (modelResponse)?.model;
                return statusResponse.send({ data: modelId ? [{ id: modelId }] : [] });
            }

            // Map common status codes to user-friendly error messages
            const azureStatusErrorMap = {
                400: 'API version may be invalid for this resource.',
                401: 'Invalid API key or insufficient permissions.',
                403: 'Invalid API key or insufficient permissions.',
                404: 'Endpoint URL appears incorrect (404).',
            };

            try {
                // ---- A) GET /models: fast sanity check for endpoint + api key + api version ----
                const apiConfigTest = await fetchImpl(modelsUrl, {
                    method: 'GET',
                    headers: { 'api-key': apiKey, 'Accept': 'application/json' },
                });

                if (!apiConfigTest.ok) {
                    let errText = '';
                    try { errText = await apiConfigTest.text(); } catch { /* response body may be empty */ }

                    console.warn('Azure OpenAI GET /models failed:', apiConfigTest.status, apiConfigTest.statusText, redactText(errText || ''));

                    const defaultMessage = `Azure Models endpoint error: ${apiConfigTest.statusText}`;
                    const message = azureStatusErrorMap[apiConfigTest.status] ?? defaultMessage;
                    return statusResponse.status(apiConfigTest.status).send({ error: true, message });
                }

                // ---- B) POST /chat/completions: verify deployment + read underlying model ID ----
                // Small, deterministic probe to minimize cost/latency
                const modelPayload = {
                    messages: [{ role: 'user', content: 'Say word Hi' }],
                    stream: false,
                    max_completion_tokens: 5,
                };

                const modelRequest = await fetchImpl(chatUrl, {
                    method: 'POST',
                    headers: { 'api-key': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
                    body: JSON.stringify(modelPayload),
                });

                let modelResponse;
                try {
                    modelResponse = await modelRequest.json();
                } catch {
                    modelResponse = { raw: 'Failed to parse JSON response from chat completions probe.' };
                }

                const modelId = /** @type {any} */ (modelResponse)?.model;
                if (!modelId) {
                    console.warn('Azure status check succeeded but could not find a model ID in the response.');
                    console.debug('Azure Response Body:', modelResponse);
                    // Keep a benign success to avoid UX disruption in the UI
                    return statusResponse.send({ data: [] });
                }

                console.info(color.green('Azure OpenAI connection successful. Detected model:'), modelId);
                // Consistent response format: always an array of { id }
                return statusResponse.send({ data: [{ id: modelId }] });
            } catch (error) {
                console.error('Azure OpenAI status check connection error:', redactError(error));
                return statusResponse.status(500).send({ error: true, message: 'Failed to connect to the Azure endpoint.' });
            }
        } else if (source === CHAT_COMPLETION_SOURCES.SILICONFLOW) {
            const defaultApiUrl = request.body.siliconflow_endpoint === SILICONFLOW_ENDPOINT.CN
                ? API_SILICONFLOW_CN : API_SILICONFLOW;
            const ep = resolveStatusEndpoint('siliconflow', request.body, defaultApiUrl);
            hasCustomUrl = ep.hasCustomUrl;
            apiUrl = ep.apiUrl;
            apiKey = await resolveProbeApiKey(SECRET_KEYS.SILICONFLOW, {
                endpointMode: ep.mode,
                targetUrl: ep.rawUrl || apiUrl,
                alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                officialOrigin: ['https://api.siliconflow.com', 'https://api.siliconflow.cn'],
            });
            headers = {};
            if (!ep.hasCustomUrl) {
                queryParams = { type: 'text', sub_type: 'chat' };
            }
        } else if (source === CHAT_COMPLETION_SOURCES.WORKERS_AI) {
            const ep = resolveStatusEndpoint('workers_ai', request.body, '');
            if (ep.hasCustomUrl) {
                hasCustomUrl = ep.hasCustomUrl;
                apiUrl = ep.apiUrl;
                apiKey = await resolveProbeApiKey(SECRET_KEYS.WORKERS_AI, {
                    endpointMode: ep.mode,
                    targetUrl: ep.rawUrl || apiUrl,
                    alternateTargetUrl: resolveAlternateTargetUrl(ep.rawUrl, apiUrl),
                    officialOrigin: 'https://api.cloudflare.com',
                });
                headers = {};
            } else {
                apiKey = isDraftProbe && draftNoAuth
                    ? ''
                    : (isDraftProbe && draftApiKey
                        ? draftApiKey
                        : resolveRequestSecret(request, SECRET_KEYS.WORKERS_AI));

                if (!apiKey) {
                    if (isDraftProbe) {
                        throw new ProbeError(400, 'missing_api_key', 'Cloudflare Workers AI API key is missing.');
                    }
                    console.warn('Cloudflare Workers AI API key is missing.');
                    return statusResponse.status(400).send({ error: true });
                }

                const accountId = String(request.body.workers_ai_account_id || '').trim();
                if (!accountId) {
                    if (isDraftProbe) {
                        throw new ProbeError(400, 'invalid_request', 'Cloudflare Account ID is required.');
                    }
                    console.warn('Cloudflare Workers AI Account ID is missing.');
                    return statusResponse.status(400).send({ error: true });
                }

                const modelsUrl = new URL(`${API_WORKERS_AI}/${encodeURIComponent(accountId)}/ai/models/search`);
                modelsUrl.searchParams.set('task', 'Text Generation');
                modelsUrl.searchParams.set('per_page', '1000');

                if (isDraftProbe) {
                    const response = await fetchImpl(modelsUrl, {
                        method: 'GET',
                        headers: {
                            'Authorization': 'Bearer ' + apiKey,
                        },
                        redirect: 'manual',
                        signal: abortController.signal,
                    });
                    const data = await readProbeJsonResponse(response, byteBudget, abortController.signal);
                    const models = Array.isArray(data?.result)
                        ? data.result.map(model => ({ ...model, id: model.name }))
                        : [];
                    console.debug('Available Cloudflare Workers AI models:', models.map(m => m.id));
                    return statusResponse.send({ data: models });
                }

                try {
                    const response = await fetchImpl(modelsUrl, {
                        method: 'GET',
                        headers: {
                            'Authorization': 'Bearer ' + apiKey,
                        },
                    });

                    if (response.ok) {
                        /** @type {any} */
                        const data = await response.json();
                        const models = Array.isArray(data?.result)
                            ? data.result.map(model => ({ ...model, id: model.name }))
                            : [];

                        console.debug('Available Cloudflare Workers AI models:', models.map(m => m.id));
                        return statusResponse.send({ data: models });
                    } else {
                        console.warn('Cloudflare Workers AI models endpoint failed:', response.status, response.statusText);
                        return statusResponse.status(response.status).send({ error: true });
                    }
                } catch (error) {
                    console.error('Error fetching Cloudflare Workers AI models:', redactError(error));
                    return statusResponse.status(500).send({ error: true });
                }
            }
        } else {
            if (isDraftProbe) {
                throw new ProbeError(400, 'unsupported_source', 'This chat completion source is not supported yet.');
            }
            console.warn('This chat completion source is not supported yet.');
            return statusResponse.status(400).send({ error: true });
        }

        if (!apiKey && !hasCustomUrl && source !== CHAT_COMPLETION_SOURCES.CUSTOM && !(isDraftProbe && draftNoAuth && source === CHAT_COMPLETION_SOURCES.POLLINATIONS)) {
            if (isDraftProbe) {
                throw new ProbeError(400, 'missing_api_key', 'Chat Completion API key is missing.');
            }
            console.warn('Chat Completion API key is missing.');
            return statusResponse.status(400).send({ error: true });
        }

        let modelsUrl;
        try {
            modelsUrl = new URL(urlJoin(apiUrl, '/models'));
        } catch {
            if (isDraftProbe) {
                throw new ProbeError(400, 'invalid_url', 'Target URL is not a valid URL.');
            }
            throw new Error('Invalid models endpoint URL.');
        }
        Object.keys(queryParams).forEach(key => {
            modelsUrl.searchParams.append(key, queryParams[key]);
        });

        const requestHeaders = customAuth
            ? { ...customAuth.headers, ...headers }
            : { ...(apiKey ? { 'Authorization': 'Bearer ' + apiKey } : {}), ...headers };

        const response = await fetchImpl(modelsUrl, {
            method: 'GET',
            headers: requestHeaders,
            ...(isDraftProbe
                ? { redirect: 'manual', signal: abortController.signal }
                : (customAuth?.redirect ? { redirect: customAuth.redirect } : {})),
        });

        if (isDraftProbe) {
            if (!response.ok) {
                console.error(
                    `Chat Completion draft probe failed (GET ${sanitizeUrl(modelsUrl)} -> ${response.status} ${redactText(response.statusText)}).`,
                );
            }
            let data = await readProbeJsonResponse(response, byteBudget, abortController.signal);
            data = normalizeCommonModelsResponse(source, data);
            if (!data || typeof data !== 'object') {
                throw new ProbeError(502, 'invalid_json', 'Upstream model endpoint returned an invalid JSON payload.');
            }
            return statusResponse.send(data);
        }

        if (response.ok) {
            /** @type {any} */
            let data = await response.json();
            data = normalizeCommonModelsResponse(source, data);

            statusResponse.send(data);

            if (source === CHAT_COMPLETION_SOURCES.OPENROUTER && Array.isArray(data?.data)) {
                let models = [];

                data.data.forEach(model => {
                    const context_length = model.context_length;
                    const tokens_dollar = Number(1 / (1000 * model.pricing?.prompt));
                    const tokens_rounded = (Math.round(tokens_dollar * 1000) / 1000).toFixed(0);
                    models[model.id] = {
                        tokens_per_dollar: tokens_rounded + 'k',
                        context_length: context_length,
                    };
                });

                console.info('Available OpenRouter models:', models);
            } else if (source === CHAT_COMPLETION_SOURCES.MISTRALAI) {
                const models = data?.data;
                console.info(models);
            } else {
                const models = data?.data;

                if (Array.isArray(models)) {
                    const modelIds = models.filter(x => x && typeof x === 'object').map(x => x.id).sort();
                    console.info('Available models:', modelIds);
                } else {
                    console.warn('Chat Completion endpoint did not return a list of models.');
                }
            }
        } else {
            let bodySnippet = '';
            try {
                const bodyText = await response.text();
                bodySnippet = bodyText.length > 500 ? bodyText.slice(0, 500) + '…' : bodyText;
            } catch { /* body may already be consumed or unreadable */ }
            console.error(
                `Chat Completion status check failed (GET ${sanitizeUrl(modelsUrl)} -> ${response.status} ${response.statusText}).`,
                'Either Access Token is incorrect or API endpoint is down.',
                bodySnippet ? `Response body: ${redactCustomKey(customAuth, redactText(bodySnippet))}` : '',
            );
            statusResponse.send({ error: true, data: { data: [] } });
        }
    } catch (e) {
        if (e instanceof CustomAuthError) {
            return statusResponse.status(400).send({ error: { message: e.message, code: e.code } });
        }
        if (e instanceof SecretResolutionError) {
            if (isDraftProbe) {
                const probeError = new ProbeError(400, e.code, e.message);
                return statusResponse.status(probeError.status).json({
                    error: true,
                    code: probeError.code,
                    message: probeError.message,
                });
            }
            return statusResponse.status(400).send({ error: true, message: e.message });
        }
        if (isDraftProbe || e instanceof ProbeError) {
            if (isDraftProbe && (abortController.signal.aborted || statusResponse.writableEnded || statusResponse.destroyed || isAbortError(e))) {
                if (!statusResponse.writableEnded && !statusResponse.destroyed) {
                    statusResponse.status(499).end();
                }
                return;
            }
            const probeError = e instanceof ProbeError ? e : classifyProbeError(e, abortController.signal);
            if (probeError instanceof ProbeError) {
                if (probeError.status >= 500) {
                    console.error('Draft model probe failed:', redactError(probeError));
                }
                return statusResponse.status(probeError.status).json({
                    error: true,
                    code: probeError.code,
                    ...(probeError.upstreamStatus !== undefined ? { status: probeError.upstreamStatus } : {}),
                    message: probeError.message,
                });
            }
            console.error('Draft model probe failed:', redactError(e));
            return statusResponse.status(502).json({
                error: true,
                code: 'connection_failed',
                message: 'Failed to connect to upstream model endpoint.',
            });
        }

        console.error(redactError(e));

        if (!statusResponse.headersSent) {
            statusResponse.send({ error: true });
        } else {
            statusResponse.end();
        }
    } finally {
        statusResponse.off('close', onResponseClose);
        proxyCleanup();
    }
});

router.post('/bias', async function (request, response) {
    if (!request.body || !Array.isArray(request.body))
        return response.sendStatus(400);

    try {
        const result = {};
        const model = getTokenizerModel(String(request.query.model || ''));

        // no bias for claude
        if (model == 'claude') {
            return response.send(result);
        }

        let encodeFunction;

        if (sentencepieceTokenizers.includes(model)) {
            const tokenizer = getSentencepiceTokenizer(model);
            const instance = await tokenizer?.get();
            if (!instance) {
                console.error('Tokenizer not initialized:', model);
                return response.send({});
            }
            encodeFunction = (text) => new Uint32Array(instance.encodeIds(text));
        } else if (webTokenizers.includes(model)) {
            const tokenizer = getWebTokenizer(model);
            const instance = await tokenizer?.get();
            if (!instance) {
                console.warn('Tokenizer not initialized:', model);
                return response.send({});
            }
            encodeFunction = (text) => new Uint32Array(instance.encode(text));
        } else {
            const tokenizer = getTiktokenTokenizer(model);
            encodeFunction = (tokenizer.encode.bind(tokenizer));
        }

        for (const entry of request.body) {
            if (!entry || !entry.text) {
                continue;
            }

            try {
                const tokens = getEntryTokens(entry.text, encodeFunction);

                for (const token of tokens) {
                    result[token] = entry.value;
                }
            } catch {
                console.warn('Tokenizer failed to encode:', entry.text);
            }
        }

        // not needed for cached tokenizers
        //tokenizer.free();
        return response.send(result);

        /**
         * Gets tokenids for a given entry
         * @param {string} text Entry text
         * @param {(string) => Uint32Array} encode Function to encode text to token ids
         * @returns {Uint32Array} Array of token ids
         */
        function getEntryTokens(text, encode) {
            // Get raw token ids from JSON array
            if (text.trim().startsWith('[') && text.trim().endsWith(']')) {
                try {
                    const json = JSON.parse(text);
                    if (Array.isArray(json) && json.every(x => typeof x === 'number')) {
                        return new Uint32Array(json);
                    }
                } catch {
                    // ignore
                }
            }

            // Otherwise, get token ids from tokenizer
            return encode(text);
        }
    } catch (error) {
        console.error(error);
        return response.send({});
    }
});

/**
 * Routing table: chat_completion_source → dispatch function.
 * 12 self-contained providers get dedicated dispatches; 13 OpenAI-compatible
 * providers share {@link dispatchOpenAICompatible}, which resolves the correct
 * base URL / auth / body params via internal per-source resolvers.
 * MAKERSUITE and VERTEXAI intentionally point at the same function
 * (dispatchMakerSuite handles both flavors internally).
 */
const CHAT_COMPLETION_DISPATCH_TABLE = {
    [CHAT_COMPLETION_SOURCES.CLAUDE]: dispatchClaude,
    [CHAT_COMPLETION_SOURCES.AI21]: dispatchAI21,
    [CHAT_COMPLETION_SOURCES.MAKERSUITE]: dispatchMakerSuite,
    [CHAT_COMPLETION_SOURCES.VERTEXAI]: dispatchMakerSuite,
    [CHAT_COMPLETION_SOURCES.MISTRALAI]: dispatchMistralAI,
    [CHAT_COMPLETION_SOURCES.COHERE]: dispatchCohere,
    [CHAT_COMPLETION_SOURCES.DEEPSEEK]: dispatchDeepSeek,
    [CHAT_COMPLETION_SOURCES.XAI]: dispatchXai,
    [CHAT_COMPLETION_SOURCES.AIMLAPI]: dispatchAimlapi,
    [CHAT_COMPLETION_SOURCES.CHUTES]: dispatchChutes,
    [CHAT_COMPLETION_SOURCES.MINIMAX]: dispatchMinimax,
    [CHAT_COMPLETION_SOURCES.ELECTRONHUB]: dispatchElectronHub,
    [CHAT_COMPLETION_SOURCES.AZURE_OPENAI]: dispatchAzureOpenAI,
    // Shared OpenAI-compatible cascade (12 providers)
    [CHAT_COMPLETION_SOURCES.OPENAI]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.OPENROUTER]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.CUSTOM]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.OPENAI_RESPONSES]: dispatchOpenAIResponses,
    [CHAT_COMPLETION_SOURCES.PERPLEXITY]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.GROQ]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.FIREWORKS]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.NANOGPT]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.POLLINATIONS]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.MOONSHOT]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.ZAI]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.SILICONFLOW]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.WORKERS_AI]: dispatchOpenAICompatible,
};

/**
 * Resolve the dispatch function for a chat-completion request body.
 * Exported for the handler unit test; consumed by the runLukerDispatch thunk below.
 * @param {any} body Parsed request body
 * @returns {(ctx: import('../../luker-dispatch/context.js').DispatchContext) => Promise<void>}
 */
export function selectChatCompletionDispatch(body) {
    const source = String(body?.chat_completion_source || '');
    const fn = CHAT_COMPLETION_DISPATCH_TABLE[source];
    if (!fn) throw new Error(`Unsupported chat_completion_source: ${source}`);
    return fn;
}

const CHAT_GENERATE_URL_GUARD_CONFIG = Object.freeze({
    [CHAT_COMPLETION_SOURCES.OPENAI]: { secretKey: SECRET_KEYS.OPENAI, officialOrigin: 'https://api.openai.com', normSource: 'openai' },
    [CHAT_COMPLETION_SOURCES.CLAUDE]: { secretKey: SECRET_KEYS.CLAUDE, officialOrigin: 'https://api.anthropic.com', normSource: 'claude' },
    [CHAT_COMPLETION_SOURCES.OPENROUTER]: { secretKey: SECRET_KEYS.OPENROUTER, officialOrigin: 'https://openrouter.ai', normSource: 'openrouter' },
    [CHAT_COMPLETION_SOURCES.AI21]: { secretKey: SECRET_KEYS.AI21, officialOrigin: 'https://api.ai21.com', normSource: 'ai21' },
    [CHAT_COMPLETION_SOURCES.MAKERSUITE]: { secretKey: SECRET_KEYS.MAKERSUITE, officialOrigin: 'https://generativelanguage.googleapis.com', normSource: 'makersuite' },
    [CHAT_COMPLETION_SOURCES.MISTRALAI]: { secretKey: SECRET_KEYS.MISTRALAI, officialOrigin: 'https://api.mistral.ai', normSource: 'mistral' },
    [CHAT_COMPLETION_SOURCES.COHERE]: { secretKey: SECRET_KEYS.COHERE, officialOrigin: ['https://api.cohere.ai', 'https://api.cohere.com'], normSource: 'cohere' },
    [CHAT_COMPLETION_SOURCES.PERPLEXITY]: { secretKey: SECRET_KEYS.PERPLEXITY, officialOrigin: 'https://api.perplexity.ai', normSource: 'perplexity' },
    [CHAT_COMPLETION_SOURCES.GROQ]: { secretKey: SECRET_KEYS.GROQ, officialOrigin: 'https://api.groq.com', normSource: 'groq' },
    [CHAT_COMPLETION_SOURCES.DEEPSEEK]: { secretKey: SECRET_KEYS.DEEPSEEK, officialOrigin: 'https://api.deepseek.com', normSource: 'deepseek' },
    [CHAT_COMPLETION_SOURCES.XAI]: { secretKey: SECRET_KEYS.XAI, officialOrigin: 'https://api.x.ai', normSource: 'xai' },
    [CHAT_COMPLETION_SOURCES.AIMLAPI]: { secretKey: SECRET_KEYS.AIMLAPI, officialOrigin: 'https://api.aimlapi.com', normSource: 'aimlapi' },
    [CHAT_COMPLETION_SOURCES.CHUTES]: { secretKey: SECRET_KEYS.CHUTES, officialOrigin: ['https://llm.chutes.ai', 'https://api.chutes.ai'], normSource: 'chutes' },
    [CHAT_COMPLETION_SOURCES.ELECTRONHUB]: { secretKey: SECRET_KEYS.ELECTRONHUB, officialOrigin: 'https://api.electronhub.ai', normSource: 'electronhub' },
    [CHAT_COMPLETION_SOURCES.NANOGPT]: { secretKey: SECRET_KEYS.NANOGPT, officialOrigin: ['https://nano-gpt.com', 'https://api.nano-gpt.com'], normSource: 'nanogpt' },
    [CHAT_COMPLETION_SOURCES.FIREWORKS]: { secretKey: SECRET_KEYS.FIREWORKS, officialOrigin: 'https://api.fireworks.ai', normSource: 'fireworks' },
    [CHAT_COMPLETION_SOURCES.MOONSHOT]: { secretKey: SECRET_KEYS.MOONSHOT, officialOrigin: 'https://api.moonshot.ai', normSource: 'moonshot' },
    [CHAT_COMPLETION_SOURCES.MINIMAX]: { secretKey: SECRET_KEYS.MINIMAX, officialOrigin: ['https://api.minimax.io', 'https://api.minimaxi.com'], normSource: 'minimax' },
    [CHAT_COMPLETION_SOURCES.POLLINATIONS]: { secretKey: SECRET_KEYS.POLLINATIONS, officialOrigin: 'https://gen.pollinations.ai', normSource: 'pollinations' },
    [CHAT_COMPLETION_SOURCES.ZAI]: { secretKey: SECRET_KEYS.ZAI, officialOrigin: ['https://api.z.ai', 'https://open.bigmodel.cn'], normSource: 'zai' },
    [CHAT_COMPLETION_SOURCES.SILICONFLOW]: { secretKey: SECRET_KEYS.SILICONFLOW, officialOrigin: ['https://api.siliconflow.com', 'https://api.siliconflow.cn'], normSource: 'siliconflow' },
    [CHAT_COMPLETION_SOURCES.WORKERS_AI]: { secretKey: SECRET_KEYS.WORKERS_AI, officialOrigin: 'https://api.cloudflare.com', normSource: 'workers_ai' },
});

async function guardChatGenerateSavedSecretUrl(req, { skipCustomGuard = false } = {}) {
    const body = req.body || {};
    const source = String(body.chat_completion_source || '');
    if (!source) return;

    let rawUrl = '';
    let secretKey = '';
    /** @type {string | string[]} */
    let officialOrigin = '';
    let normSource = '';

    if (source === CHAT_COMPLETION_SOURCES.CUSTOM) {
        if (skipCustomGuard) return;
        rawUrl = String(body.custom_url || '').trim();
        secretKey = SECRET_KEYS.CUSTOM;
        normSource = 'custom';
    } else if (source === CHAT_COMPLETION_SOURCES.OPENAI_RESPONSES) {
        rawUrl = String(body.responses_url || '').trim();
        secretKey = SECRET_KEYS.OPENAI_RESPONSES;
        officialOrigin = 'https://api.openai.com';
        normSource = 'openai_responses';
    } else if (source === CHAT_COMPLETION_SOURCES.AZURE_OPENAI) {
        rawUrl = String(body.azure_base_url || '').trim();
        secretKey = SECRET_KEYS.AZURE_OPENAI;
    } else if (source === CHAT_COMPLETION_SOURCES.VERTEXAI) {
        if (String(body.reverse_proxy || '').trim()) return;
        rawUrl = String(body.base_url || '').trim();
        if (!rawUrl) return;
        const authMode = body.vertexai_auth_mode || 'express';
        secretKey = authMode === 'full' ? SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT : SECRET_KEYS.VERTEXAI;
        officialOrigin = getVertexModelsHost(String(body.vertexai_region || 'us-central1'));
    } else if (Object.hasOwn(CHAT_GENERATE_URL_GUARD_CONFIG, source)) {
        if (String(body.reverse_proxy || '').trim()) return;
        rawUrl = String(body.base_url || '').trim();
        if (!rawUrl) return;
        ({ secretKey, officialOrigin, normSource } = CHAT_GENERATE_URL_GUARD_CONFIG[source]);
    } else {
        return;
    }

    if (!rawUrl || !secretKey) return;

    const resolvedSecret = resolveRequestSecret(req, secretKey);
    if (!resolvedSecret) return;

    let normalizedUrl = '';
    if (normSource) {
        try {
            normalizedUrl = normalizeProviderBaseUrl(normSource, rawUrl);
        } catch {
            // Let assertSavedSecretAllowedForUrl reject invalid URLs uniformly.
        }
    }

    await assertSavedSecretAllowedForUrl(req, {
        targetUrl: rawUrl,
        alternateTargetUrl: resolveAlternateTargetUrl(rawUrl, normalizedUrl),
        officialOrigin,
        mode: 'cc',
    });
}

router.post('/generate', async (req, res) => {
    let customAuth;
    if (req.body?.chat_completion_source === CHAT_COMPLETION_SOURCES.CUSTOM) {
        try {
            customAuth = resolveCustomAuth(req.user.directories, req.body);
        } catch (error) {
            if (error instanceof CustomAuthError) {
                return res.status(400).send({ error: { message: error.message, code: error.code } });
            }
            console.error('Chat completion custom auth failed:', redactError(error));
            return res.status(500).json({ error: { code: 'internal_error', message: 'Internal server error.' } });
        }
    }
    try {
        await guardChatGenerateSavedSecretUrl(req, { skipCustomGuard: Boolean(customAuth) });
    } catch (error) {
        if (error instanceof ProbeError || error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: { code: error.code, message: error.message } });
        }
        console.error('Chat completion secret URL guard failed:', redactError(error));
        return res.status(500).json({ error: { code: 'internal_error', message: 'Internal server error.' } });
    }
    const body = req.body || {};
    const postProcessingType = body.custom_prompt_post_processing;
    // Defer `custom_prompt_post_processing` to a runner hook so plain-text
    // function-calling expansion (history normalization + protocol injection)
    // runs BEFORE post-processing on both Attempt 1 and retry rounds, stripping
    // structured replay sidecars unconsumed by the target channel before merging.
    const postProcessMessages = postProcessingType
        ? (messages) => (Array.isArray(messages)
            ? postProcessPrompt(
                stripUnusedReplayFieldsForSource(
                    messages,
                    req.body?.chat_completion_source ?? body.chat_completion_source,
                    { model: req.body?.model ?? body.model },
                ),
                postProcessingType,
                getPromptNames(req),
            )
            : messages)
        : null;
    if (postProcessMessages) {
        console.info('Applying custom prompt post-processing of type', postProcessingType);
    }
    if (body.json_schema?.value) {
        body.json_schema.value = flattenSchema(body.json_schema.value, body.chat_completion_source);
    }
    return runLukerDispatch(req, res, {
        endpoint: 'chat-completions',
        select: (b) => selectChatCompletionDispatch(b),
        pipeline: createTextDispatchPipeline({
            endpoint: 'chat-completions',
            enableCompatRewrite: true,
            enablePlainTextTools: true,
            postProcessMessages,
        }),
    });
});

const multimodalModels = express.Router();

multimodalModels.post('/pollinations', async (_req, res) => {
    try {
        const response = await fetch('https://gen.pollinations.ai/models');

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();

        if (!Array.isArray(data)) {
            return res.json([]);
        }

        const multimodalModels = data
            .filter(m => Array.isArray(m?.input_modalities))
            .filter(m => m.input_modalities.includes('image'))
            .map(m => m.name);
        return res.json(multimodalModels);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/aimlapi', async (_req, res) => {
    try {
        const response = await fetch('https://api.aimlapi.com/v1/models');

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();

        if (!Array.isArray(data?.data)) {
            return res.json([]);
        }

        const multimodalModels = data.data.filter(m => m?.features?.includes('openai/chat-completion.vision')).map(m => m.id);
        return res.json(multimodalModels);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/nanogpt', async (_req, res) => {
    try {
        const response = await fetch(`${NANOGPT_HOST}/api/v1/models?detailed=true`);

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();

        if (!Array.isArray(data?.data)) {
            return res.json([]);
        }

        const multimodalModels = data.data.filter(m => m?.capabilities?.vision).map(m => m.id);
        return res.json(multimodalModels);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/electronhub', async (_req, res) => {
    try {
        const response = await fetch('https://api.electronhub.ai/v1/models');

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();
        const multimodalModels = data.data.filter(m => m.metadata?.vision).map(m => m.id);
        return res.json(multimodalModels);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/chutes', async (req, res) => {
    try {
        const key = resolveRequestSecret(req, SECRET_KEYS.CHUTES);

        if (!key) {
            return res.json([]);
        }

        const response = await fetch('https://llm.chutes.ai/v1/models', {
            headers: {
                'Authorization': `Bearer ${key}`,
            },
        });

        if (!response.ok) {
            return res.json([]);
        }

        const data = await response.json();

        const modelsData = /** @type {{object: string, data: Array<{id: string, input_modalities?: string[]}>}} */ (data);
        const multimodalModels = modelsData.data
            .filter(m => m.input_modalities?.includes('image'))
            .map(m => m.id);
        return res.json(multimodalModels);
    } catch (error) {
        if (error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return res.sendStatus(500);
    }
});

async function resolveMultimodalModelsEndpoint(req, { source, defaultUrl, officialOrigin, secretKey }) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const endpoint = resolveUpstreamEndpoint({
        source,
        body,
        defaultUrl,
        readSecret: () => resolveRequestSecret(req, secretKey),
    });
    assertHttpUpstreamUrl(endpoint.url, 'upstream URL');
    if (endpoint.mode === 'base_url' && endpoint.apiKey) {
        await assertSavedSecretAllowedForUrl(req, {
            targetUrl: endpoint.rawUrl || endpoint.url,
            alternateTargetUrl: resolveAlternateTargetUrl(endpoint.rawUrl, endpoint.url),
            officialOrigin,
            mode: 'cc',
        });
    }
    return endpoint;
}

multimodalModels.post('/mistral', async (req, res) => {
    try {
        const endpoint = await resolveMultimodalModelsEndpoint(req, {
            source: 'mistral',
            defaultUrl: API_MISTRAL,
            officialOrigin: 'https://api.mistral.ai',
            secretKey: SECRET_KEYS.MISTRALAI,
        });
        const key = endpoint.apiKey;

        if (!key && !endpoint.hasCustomUrl) {
            return res.json([]);
        }

        const response = await fetch(`${trimTrailingSlash(endpoint.url)}/models`, {
            headers: key ? { 'Authorization': `Bearer ${key}` } : {},
        });

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();
        if (!Array.isArray(data?.data)) {
            return res.json([]);
        }
        const multimodalModels = data.data.filter(m => m?.capabilities?.vision).map(m => m.id);
        return res.json(multimodalModels);
    } catch (error) {
        if (error instanceof ProbeError) {
            return res.status(error.status).json({ error: error.code, message: error.message });
        }
        if (isInvalidUrlError(error)) {
            return res.status(400).json({ error: 'invalid_url', message: error.message });
        }
        if (error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/xai', async (req, res) => {
    try {
        const endpoint = await resolveMultimodalModelsEndpoint(req, {
            source: 'xai',
            defaultUrl: API_XAI,
            officialOrigin: 'https://api.x.ai',
            secretKey: SECRET_KEYS.XAI,
        });
        const key = endpoint.apiKey;

        if (!key && !endpoint.hasCustomUrl) {
            return res.json([]);
        }

        // xAI's /models endpoint doesn't return modality info, so we must use /language-models instead
        const response = await fetch(`${trimTrailingSlash(endpoint.url)}/language-models`, {
            headers: key ? { 'Authorization': `Bearer ${key}` } : {},
        });

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();
        if (!Array.isArray(data?.models)) {
            return res.json([]);
        }
        const multimodalModels = data.models.filter(m => m?.input_modalities?.includes('image')).map(m => m.id);
        if (!multimodalModels.includes('grok-4-0709')) {
            // The endpoint says it doesn't support images, but it does
            multimodalModels.push('grok-4-0709');
        }
        return res.json(multimodalModels);
    } catch (error) {
        if (error instanceof ProbeError) {
            return res.status(error.status).json({ error: error.code, message: error.message });
        }
        if (isInvalidUrlError(error)) {
            return res.status(400).json({ error: 'invalid_url', message: error.message });
        }
        if (error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/moonshot', async (req, res) => {
    try {
        const endpoint = await resolveMultimodalModelsEndpoint(req, {
            source: 'moonshot',
            defaultUrl: API_MOONSHOT,
            officialOrigin: 'https://api.moonshot.ai',
            secretKey: SECRET_KEYS.MOONSHOT,
        });
        const key = endpoint.apiKey;

        if (!key && !endpoint.hasCustomUrl) {
            return res.json([]);
        }

        const response = await fetch(`${trimTrailingSlash(endpoint.url)}/models`, {
            headers: key ? { 'Authorization': `Bearer ${key}` } : {},
        });

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();
        if (!Array.isArray(data?.data)) {
            return res.json([]);
        }

        const multimodalModels = data.data.filter(m => m?.supports_image_in).map(m => m.id);
        return res.json(multimodalModels);
    } catch (error) {
        if (error instanceof ProbeError) {
            return res.status(error.status).json({ error: error.code, message: error.message });
        }
        if (isInvalidUrlError(error)) {
            return res.status(400).json({ error: 'invalid_url', message: error.message });
        }
        if (error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/workers_ai', async (req, res) => {
    try {
        const key = resolveRequestSecret(req, SECRET_KEYS.WORKERS_AI);
        const accountId = String(req.body.workers_ai_account_id || '').trim();

        if (!key || !accountId) {
            return res.json([]);
        }

        const apiUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/models/search?task=Text+Generation&per_page=1000`;
        const response = await fetch(apiUrl, {
            method: 'GET',
            headers: { 'Authorization': 'Bearer ' + key },
        });

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();
        const models = Array.isArray(data?.result)
            ? data.result
                .filter(m => Array.isArray(m.properties) && m.properties.some(p => p.property_id === 'vision' && p.value === 'true'))
                .map(m => m.name)
            : [];
        return res.json(models);
    } catch (error) {
        if (error instanceof SecretResolutionError) {
            return res.status(error.status).json({ error: error.message });
        }
        console.error(error);
        return res.sendStatus(500);
    }
});

router.use('/multimodal-models', multimodalModels);

router.post('/process', async function (request, response) {
    try {
        if (!Array.isArray(request.body.messages)) {
            return response.status(400).send({ error: 'Invalid messages format' });
        }

        if (!Object.values(PROMPT_PROCESSING_TYPE).includes(request.body.type)) {
            return response.status(400).send({ error: 'Unknown processing type' });
        }

        const sourceMessages = request.body.chat_completion_source
            ? stripUnusedReplayFieldsForSource(request.body.messages, request.body.chat_completion_source, {
                model: request.body.model,
            })
            : request.body.messages;
        const messages = postProcessPrompt(sourceMessages, request.body.type, getPromptNames(request));
        return response.send({ messages });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});
