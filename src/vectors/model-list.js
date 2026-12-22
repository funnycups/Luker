// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Vector backend — model list adapters.
//
// Every embedding / rerank source publishes its catalog through a different
// endpoint and response shape. This module keeps those differences in one
// place so `/api/vector/models` stays a thin dispatcher.

import rawFetch from 'node-fetch';
import urlJoin from 'url-join';
import { guardAbortedFetch } from '../util/node-fetch.js';

const fetch = guardAbortedFetch(rawFetch);

import { SECRET_KEYS, SecretResolutionError, parseRequestedSecretId, resolveRequestSecret } from '../secrets/manager.js';
import { getCommonCredentials } from './source-settings.js';
import { getConfigValue, trimV1 } from '../util.js';
import { normalizeProviderBaseUrl } from '../util/base-url.js';
import {
    assertHttpUpstreamUrl,
    isInvalidUrlError,
    resolveEndpointMode,
    resolveReverseProxyUrl,
    resolveVertexBaseUrl,
} from '../util/upstream-endpoint.js';
import { setAdditionalHeadersByType } from '../additional-headers.js';
import { CLIENT_NAME_HEADERS, OPENROUTER_HEADERS, TEXTGEN_TYPES } from '../constants.js';
import { fetchGoogleModels } from '../endpoints/backends/google-models.js';
import { buildVertexModelsUrl, fetchVertexModels, getVertexModelsHost } from '../endpoints/backends/vertex-models.js';
import { normalizeVertexRegion } from '../endpoints/vertex-host.js';
import { getVertexAIAuth } from '../endpoints/google.js';
import {
    MAX_MODEL_LIST_BYTES,
    ProbeError,
    assertSavedSecretAllowedForUrl,
    classifyProbeError,
    isAbortError,
    parseDraftProbeAuth,
    readProbeJsonResponse,
    resolveAlternateTargetUrl,
} from '../endpoints/backends/model-list-probe-utils.js';

const DEFAULT_URLS = {
    openai: 'https://api.openai.com/v1',
    cohere: 'https://api.cohere.com/v1',
    jina: 'https://api.jina.ai/v1',
    mistral: 'https://api.mistral.ai/v1',
    togetherai: 'https://api.together.xyz/v1',
    openrouter: 'https://openrouter.ai/api/v1',
    electronhub: 'https://api.electronhub.ai/v1',
    nanogpt: 'https://nano-gpt.com/api/v1',
    siliconflow: 'https://api.siliconflow.com/v1',
    siliconflowCn: 'https://api.siliconflow.cn/v1',
    makersuite: 'https://generativelanguage.googleapis.com',
};

/**
 * @param {object} request Express request
 * @param {string} secretKey Secret store key
 * @param {{reverseProxy: string, proxyPassword: string, secretId: string}} credentials
 * @param {{isDraftProbe: boolean, draftApiKey: string, mode: 'embed'|'rerank'}} probeContext
 * @param {{targetUrl?: string, alternateTargetUrl?: string, officialOrigin?: string | string[]}} [guard]
 * @returns {Promise<string>} API key
 */
async function resolveKey(request, secretKey, credentials, probeContext, { targetUrl = '', alternateTargetUrl = '', officialOrigin = '' } = {}) {
    if (probeContext?.isDraftProbe && probeContext.draftNoAuth) {
        return '';
    }
    if (probeContext?.isDraftProbe && probeContext.draftApiKey) {
        return probeContext.draftApiKey;
    }
    if (credentials.reverseProxy && credentials.proxyPassword) {
        return credentials.proxyPassword;
    }
    if (probeContext?.isDraftProbe && targetUrl) {
        await assertSavedSecretAllowedForUrl(request, {
            targetUrl,
            alternateTargetUrl,
            officialOrigin,
            mode: probeContext.mode,
        });
    }
    if (credentials.reverseProxy) {
        return '';
    }
    const resolvedSecret = resolveRequestSecret(request, secretKey);
    if (!probeContext?.isDraftProbe && resolvedSecret && targetUrl) {
        await assertSavedSecretAllowedForUrl(request, {
            targetUrl,
            alternateTargetUrl,
            officialOrigin,
            mode: probeContext.mode,
        });
    }
    return resolvedSecret;
}

/**
 * @param {string} url
 * @param {{headers?: Record<string, string>, fetchImpl?: typeof fetch, probeContext?: {isDraftProbe: boolean, signal?: AbortSignal, byteBudget?: {remaining: number} | null}}} [options]
 * @returns {Promise<any>}
 */
async function fetchJson(url, { headers = {}, fetchImpl = fetch, probeContext } = {}) {
    /** @type {Record<string, any>} */
    const fetchOptions = { method: 'GET', headers };
    if (probeContext?.signal) {
        fetchOptions.signal = probeContext.signal;
    }
    if (probeContext?.isDraftProbe) {
        fetchOptions.redirect = 'manual';
    }

    const response = await fetchImpl(url, fetchOptions);
    if (probeContext?.isDraftProbe) {
        return readProbeJsonResponse(response, probeContext.byteBudget, probeContext.signal);
    }

    if (!response.ok) {
        let detail = '';
        try {
            detail = (await response.text()).slice(0, 300);
        } catch {
            // Response body is optional in error reporting.
        }
        throw new Error(`Model list request failed (${response.status} ${response.statusText})${detail ? `: ${detail}` : ''}`);
    }
    return response.json();
}

/**
 * @param {any} data
 * @param {{filter?: (model: any) => boolean, map?: (model: any) => {id: string, name?: string}}} [options]
 * @returns {{id: string, name?: string}[]}
 */
function mapOpenAIStyle(data, { filter, map } = {}) {
    const items = Array.isArray(data?.data) ? data.data : [];
    const filtered = typeof filter === 'function' ? items.filter(filter) : items;
    return filtered
        .map(item => (typeof map === 'function' ? map(item) : { id: String(item?.id || '') }))
        .filter(model => model.id);
}

function resolveCloudVectorEndpoint(sourceKey, request, credentials, defaultUrl) {
    if (credentials.reverseProxy) {
        const base = resolveVectorReverseProxyUrl(sourceKey, credentials.reverseProxy);
        return { customUrl: credentials.reverseProxy, base, isReverseProxy: true };
    }
    const rawBaseUrl = typeof request?.body?.base_url === 'string'
        ? request.body.base_url.trim()
        : '';
    if (rawBaseUrl) {
        const base = resolveVectorBaseUrl(sourceKey, rawBaseUrl);
        return { customUrl: rawBaseUrl, base, isReverseProxy: false };
    }
    return {
        customUrl: '',
        base: normalizeProviderBaseUrl(sourceKey, defaultUrl),
        isReverseProxy: false,
    };
}

async function listOpenAI(request, credentials, fetchImpl, probeContext) {
    const { customUrl, base } = resolveCloudVectorEndpoint('openai', request, credentials, DEFAULT_URLS.openai);
    const key = await resolveKey(request, SECRET_KEYS.OPENAI, credentials, probeContext, {
        targetUrl: customUrl || base,
        alternateTargetUrl: resolveAlternateTargetUrl(customUrl, base),
        officialOrigin: 'https://api.openai.com',
    });
    const data = await fetchJson(`${base}/models`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        fetchImpl,
        probeContext,
    });
    // The official catalog mixes chat and embedding models with no modality
    // field, so the name is the only discriminator. A custom endpoint may use
    // arbitrary names, so every model it returns is offered.
    return mapOpenAIStyle(data, {
        filter: customUrl
            ? undefined
            : model => String(model?.id || '').includes('embedding'),
    });
}

async function listCohere(request, credentials, mode, fetchImpl, probeContext) {
    const { customUrl, base, isReverseProxy } = resolveCloudVectorEndpoint('cohere', request, credentials, DEFAULT_URLS.cohere);
    const modelsBase = isReverseProxy ? base : base.replace(/\/v2$/, '/v1');
    const key = await resolveKey(request, SECRET_KEYS.COHERE, credentials, probeContext, {
        targetUrl: customUrl || modelsBase,
        alternateTargetUrl: resolveAlternateTargetUrl(customUrl, modelsBase),
        officialOrigin: ['https://api.cohere.ai', 'https://api.cohere.com'],
    });
    if (!key && !customUrl) {
        if (probeContext.isDraftProbe) {
            throw new ProbeError(400, 'missing_api_key', 'No Cohere API key found.');
        }
        throw new Error('No Cohere API key found.');
    }
    const endpoint = mode === 'rerank' ? 'rerank' : 'embed';
    const data = await fetchJson(`${modelsBase}/models?endpoint=${endpoint}`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        fetchImpl,
        probeContext,
    });
    const items = Array.isArray(data?.models) ? data.models : [];
    return items
        .map(model => ({ id: String(model?.name || ''), name: String(model?.name || '') }))
        .filter(model => model.id);
}

async function listJina(request, credentials, mode, fetchImpl, probeContext) {
    const { customUrl, base } = resolveCloudVectorEndpoint('jina', request, credentials, DEFAULT_URLS.jina);
    const key = await resolveKey(request, SECRET_KEYS.JINA, credentials, probeContext, {
        targetUrl: customUrl || base,
        alternateTargetUrl: resolveAlternateTargetUrl(customUrl, base),
        officialOrigin: 'https://api.jina.ai',
    });
    const data = await fetchJson(`${base}/models`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        fetchImpl,
        probeContext,
    });
    const items = Array.isArray(data?.data) ? data.data : [];
    const filtered = customUrl
        ? items
        : (mode === 'rerank'
            ? items.filter(model => /reranker|colbert/i.test(String(model?.id || '')))
            : items.filter(model => Array.isArray(model?.output_modalities) && model.output_modalities.includes('embeddings')));
    return filtered
        .map(model => {
            const id = String(model?.id || '').replace(/^jina-ai\//, '');
            return { id, name: String(model?.name || id) };
        })
        .filter(model => model.id);
}

async function listMistral(request, credentials, fetchImpl, probeContext) {
    const { customUrl, base } = resolveCloudVectorEndpoint('mistral', request, credentials, DEFAULT_URLS.mistral);
    const key = await resolveKey(request, SECRET_KEYS.MISTRALAI, credentials, probeContext, {
        targetUrl: customUrl || base,
        alternateTargetUrl: resolveAlternateTargetUrl(customUrl, base),
        officialOrigin: 'https://api.mistral.ai',
    });
    if (!key && !customUrl) {
        if (probeContext.isDraftProbe) {
            throw new ProbeError(400, 'missing_api_key', 'No Mistral API key found.');
        }
        throw new Error('No Mistral API key found.');
    }
    const data = await fetchJson(`${base}/models`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        fetchImpl,
        probeContext,
    });
    return mapOpenAIStyle(data, {
        filter: customUrl
            ? undefined
            : model => Boolean(model?.capabilities?.embedding) || /embed/i.test(String(model?.id || '')),
        map: model => ({ id: String(model?.id || ''), name: String(model?.name || model?.id || '') }),
    });
}

async function listTogether(request, credentials, fetchImpl, probeContext) {
    const { customUrl, base } = resolveCloudVectorEndpoint('togetherai', request, credentials, DEFAULT_URLS.togetherai);
    const key = await resolveKey(request, SECRET_KEYS.TOGETHERAI, credentials, probeContext, {
        targetUrl: customUrl || base,
        alternateTargetUrl: resolveAlternateTargetUrl(customUrl, base),
        officialOrigin: 'https://api.together.xyz',
    });
    const data = await fetchJson(`${base}/models`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        fetchImpl,
        probeContext,
    });
    return mapOpenAIStyle(data, {
        filter: customUrl ? undefined : model => String(model?.type || '') === 'embedding',
        map: model => ({ id: String(model?.id || ''), name: String(model?.display_name || model?.id || '') }),
    });
}

async function listOpenRouter(request, credentials, fetchImpl, probeContext) {
    const { customUrl, base } = resolveCloudVectorEndpoint('openrouter', request, credentials, DEFAULT_URLS.openrouter);
    const key = await resolveKey(request, SECRET_KEYS.OPENROUTER, credentials, probeContext, {
        targetUrl: customUrl || base,
        alternateTargetUrl: resolveAlternateTargetUrl(customUrl, base),
        officialOrigin: 'https://openrouter.ai',
    });
    const data = await fetchJson(`${base}/models?output_modalities=embeddings`, {
        headers: {
            ...OPENROUTER_HEADERS,
            ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        fetchImpl,
        probeContext,
    });
    return mapOpenAIStyle(data, {
        map: model => ({ id: String(model?.id || ''), name: String(model?.name || model?.id || '') }),
    });
}

async function listElectronHub(request, credentials, fetchImpl, probeContext) {
    const { customUrl, base } = resolveCloudVectorEndpoint('electronhub', request, credentials, DEFAULT_URLS.electronhub);
    const key = await resolveKey(request, SECRET_KEYS.ELECTRONHUB, credentials, probeContext, {
        targetUrl: customUrl || base,
        alternateTargetUrl: resolveAlternateTargetUrl(customUrl, base),
        officialOrigin: 'https://api.electronhub.ai',
    });
    const data = await fetchJson(`${base}/models`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        fetchImpl,
        probeContext,
    });
    return mapOpenAIStyle(data, {
        filter: customUrl ? undefined : model => Array.isArray(model?.endpoints) && model.endpoints.includes('/v1/embeddings'),
        map: model => ({ id: String(model?.id || ''), name: String(model?.name || model?.id || '') }),
    });
}

async function listChutes(request, credentials, fetchImpl, probeContext) {
    const { customUrl, base } = resolveCloudVectorEndpoint('chutes', request, credentials, 'https://api.chutes.ai');
    const key = await resolveKey(request, SECRET_KEYS.CHUTES, credentials, probeContext, {
        targetUrl: customUrl || 'https://api.chutes.ai',
        alternateTargetUrl: resolveAlternateTargetUrl(customUrl, base),
        officialOrigin: 'https://api.chutes.ai',
    });
    if (!key && !customUrl) {
        if (probeContext.isDraftProbe) {
            throw new ProbeError(400, 'missing_api_key', 'No Chutes API key found.');
        }
        throw new Error('No Chutes API key found.');
    }
    const url = customUrl
        ? `${base}/models`
        : 'https://api.chutes.ai/chutes/?template=embedding&include_public=true&limit=999';
    const data = await fetchJson(url, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        fetchImpl,
        probeContext,
    });
    if (Array.isArray(data?.items)) {
        return data.items
            .map(model => ({ id: String(model?.slug || model?.name || ''), name: String(model?.name || model?.slug || '') }))
            .filter(model => model.id);
    }
    return mapOpenAIStyle(data, {
        map: model => ({ id: String(model?.id || ''), name: String(model?.name || model?.id || '') }),
    });
}

async function listNanoGpt(request, credentials, fetchImpl, probeContext) {
    const { customUrl, base } = resolveCloudVectorEndpoint('nanogpt', request, credentials, DEFAULT_URLS.nanogpt);
    const key = await resolveKey(request, SECRET_KEYS.NANOGPT, credentials, probeContext, {
        targetUrl: customUrl || 'https://nano-gpt.com',
        alternateTargetUrl: resolveAlternateTargetUrl(customUrl, base),
        officialOrigin: ['https://nano-gpt.com', 'https://api.nano-gpt.com'],
    });
    if (!key && !customUrl) {
        if (probeContext.isDraftProbe) {
            throw new ProbeError(400, 'missing_api_key', 'No NanoGPT API key found.');
        }
        throw new Error('No NanoGPT API key found.');
    }
    const url = customUrl ? `${base}/models` : `${base}/embedding-models`;
    const data = await fetchJson(url, {
        headers: {
            ...(key ? { Authorization: `Bearer ${key}` } : {}),
            'Accept-Encoding': 'identity',
        },
        fetchImpl,
        probeContext,
    });
    return mapOpenAIStyle(data, {
        map: model => ({ id: String(model?.id || ''), name: String(model?.name || model?.id || '') }),
    });
}

async function listSiliconFlow(request, credentials, fetchImpl, probeContext) {
    const defaultSiliconFlowUrl = request.body.siliconflow_endpoint === 'cn'
        ? DEFAULT_URLS.siliconflowCn
        : DEFAULT_URLS.siliconflow;
    const { customUrl, base } = resolveCloudVectorEndpoint('siliconflow', request, credentials, defaultSiliconFlowUrl);
    const key = await resolveKey(request, SECRET_KEYS.SILICONFLOW, credentials, probeContext, {
        targetUrl: customUrl || base,
        alternateTargetUrl: resolveAlternateTargetUrl(customUrl, base),
        officialOrigin: ['https://api.siliconflow.com', 'https://api.siliconflow.cn'],
    });
    if (!key && !customUrl) {
        if (probeContext.isDraftProbe) {
            throw new ProbeError(400, 'missing_api_key', 'No SiliconFlow API key found.');
        }
        throw new Error('No SiliconFlow API key found.');
    }
    const url = customUrl ? `${base}/models` : `${base}/models?type=text&sub_type=embedding`;
    const data = await fetchJson(url, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        fetchImpl,
        probeContext,
    });
    return mapOpenAIStyle(data);
}

async function listWorkersAi(request, credentials, fetchImpl, probeContext) {
    const key = await resolveKey(request, SECRET_KEYS.WORKERS_AI, credentials, probeContext, {
        targetUrl: 'https://api.cloudflare.com',
        officialOrigin: 'https://api.cloudflare.com',
    });
    if (!key) {
        if (probeContext.isDraftProbe) {
            throw new ProbeError(400, 'missing_api_key', 'No Cloudflare Workers AI API key found.');
        }
        throw new Error('No Cloudflare Workers AI API key found.');
    }
    const accountId = String(request.body.workers_ai_account_id || '').trim();
    if (!accountId) {
        if (probeContext.isDraftProbe) {
            throw new ProbeError(400, 'invalid_request', 'Cloudflare Account ID is required.');
        }
        throw new Error('Cloudflare Account ID is required.');
    }
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/models/search?task=Text+Embeddings&per_page=100`;
    const data = await fetchJson(url, {
        headers: { Authorization: `Bearer ${key}` },
        fetchImpl,
        probeContext,
    });
    const items = Array.isArray(data?.result) ? data.result : [];
    return items
        .map(model => ({ id: String(model?.name || ''), name: String(model?.name || '') }))
        .filter(model => model.id);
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

function resolveVectorReverseProxyUrl(sourceKey, rawUrl) {
    try {
        return resolveReverseProxyUrl(sourceKey, rawUrl);
    } catch (error) {
        if (isInvalidUrlError(error)) {
            throw new ProbeError(400, 'invalid_url', error.message);
        }
        throw error;
    }
}

function resolveVectorBaseUrl(sourceKey, rawUrl) {
    try {
        assertHttpUpstreamUrl(rawUrl, 'Base URL');
        return normalizeProviderBaseUrl(sourceKey, rawUrl);
    } catch (error) {
        if (isInvalidUrlError(error)) {
            throw new ProbeError(400, 'invalid_url', error.message);
        }
        throw error;
    }
}

function resolveVectorVertexBaseUrl(body, region) {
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

async function listMakerSuite(request, fetchImpl, probeContext) {
    const ep = resolveEndpointMode(request.body);
    const apiUrl = ep.mode === 'reverse_proxy'
        ? resolveVectorReverseProxyUrl('makersuite', ep.rawUrl)
        : (ep.mode === 'base_url'
            ? resolveVectorBaseUrl('makersuite', ep.rawUrl)
            : DEFAULT_URLS.makersuite);
    const apiVersion = getConfigValue('gemini.apiVersion', 'v1beta');

    let apiKey = '';
    if (probeContext.isDraftProbe && probeContext.draftNoAuth) {
        apiKey = '';
    } else if (probeContext.isDraftProbe && probeContext.draftApiKey) {
        apiKey = probeContext.draftApiKey;
    } else if (ep.mode === 'reverse_proxy') {
        apiKey = typeof request.body.proxy_password === 'string' ? request.body.proxy_password : '';
    } else {
        if (probeContext.isDraftProbe) {
            await assertSavedSecretAllowedForUrl(request, {
                targetUrl: ep.rawUrl || apiUrl,
                officialOrigin: DEFAULT_URLS.makersuite,
                mode: probeContext.mode,
            });
        }
        apiKey = resolveRequestSecret(request, SECRET_KEYS.MAKERSUITE);
        if (!probeContext.isDraftProbe && apiKey && ep.mode === 'base_url') {
            await assertSavedSecretAllowedForUrl(request, {
                targetUrl: ep.rawUrl || apiUrl,
                officialOrigin: DEFAULT_URLS.makersuite,
                mode: probeContext.mode,
            });
        }
    }

    if (!apiKey && !ep.hasCustomUrl) {
        if (probeContext.isDraftProbe) {
            throw new ProbeError(400, 'missing_api_key', 'Google AI Studio API key is missing.');
        }
        throw new Error('Google AI Studio API key is missing.');
    }

    const modelsUrlObj = new URL(`${apiUrl}/${apiVersion}/models`);
    if (apiKey || ep.mode === 'official') {
        modelsUrlObj.searchParams.set('key', apiKey);
    }
    const modelsUrl = probeContext.isDraftProbe
        ? modelsUrlObj.toString()
        : (ep.mode === 'base_url' && !apiKey
            ? `${apiUrl}/${apiVersion}/models`
            : `${apiUrl}/${apiVersion}/models?key=${apiKey}`);

    const models = await fetchGoogleModels(modelsUrl, fetchImpl, {
        supportedMethods: ['embedContent', 'batchEmbedContents'],
        ...(probeContext.signal ? { signal: probeContext.signal } : {}),
        ...(probeContext.isDraftProbe ? { redirect: 'manual', byteBudget: probeContext.byteBudget } : {}),
    });
    return models.map(model => ({ id: String(model.id), name: String(model.displayName || model.id) }));
}

async function listVertexAi(request, fetchImpl, probeContext) {
    let region;
    if (probeContext.isDraftProbe) {
        try {
            const normalized = normalizeVertexRegion(request.body.vertexai_region);
            region = normalized || 'us-central1';
        } catch {
            throw new ProbeError(400, 'invalid_request', 'Invalid Vertex AI region.');
        }
    } else {
        region = String(request.body.vertexai_region || 'us-central1');
    }
    const { mode, origin, rawUrl } = resolveVectorVertexBaseUrl(request.body, region);
    /** @type {Record<string, string>} */
    let headers = {};
    let modelsUrl;

    if (probeContext.isDraftProbe) {
        if (probeContext.draftNoAuth) {
            if (mode === 'official') {
                throw new ProbeError(400, 'missing_api_key', 'Vertex AI authentication is missing.');
            }
            modelsUrl = buildVertexModelsUrl({ region, origin });
        } else if (probeContext.draftApiKey) {
            const baseUrl = buildVertexModelsUrl({ region, origin });
            if (mode === 'reverse_proxy') {
                modelsUrl = baseUrl;
                headers['Authorization'] = `Bearer ${probeContext.draftApiKey}`;
            } else if (mode === 'base_url') {
                modelsUrl = baseUrl;
                headers['x-goog-api-key'] = probeContext.draftApiKey;
            } else {
                const urlObj = new URL(baseUrl);
                urlObj.searchParams.set('key', probeContext.draftApiKey);
                modelsUrl = urlObj.toString();
            }
        } else {
            if (mode === 'base_url') {
                await assertSavedSecretAllowedForUrl(request, {
                    targetUrl: rawUrl,
                    officialOrigin: getVertexModelsHost(region),
                    mode: probeContext.mode,
                });
            }
            let auth;
            try {
                auth = await getVertexAIAuth(request, { signal: probeContext.signal });
            } catch (err) {
                if (probeContext.signal?.aborted || isAbortError(err)) {
                    throw err;
                }
                if (err instanceof SecretResolutionError) {
                    throw new ProbeError(err.status, err.code, err.message);
                }
                throw new ProbeError(400, 'missing_api_key', err?.message || 'Vertex AI authentication is missing.');
            }
            ({ modelsUrl, headers } = applyVertexModelsAuth({ mode, origin, region, auth }));
        }
    } else {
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
                    mode: probeContext.mode,
                });
            }
        }
        const auth = await getVertexAIAuth(request, { signal: probeContext.signal });
        ({ modelsUrl, headers } = applyVertexModelsAuth({ mode, origin, region, auth }));
    }

    const models = await fetchVertexModels(modelsUrl, {
        headers,
        fetchImpl,
        ...(probeContext.signal ? { signal: probeContext.signal } : {}),
        ...(probeContext.isDraftProbe ? { redirect: 'manual', byteBudget: probeContext.byteBudget } : {}),
    });
    return mode !== 'official'
        ? models
        : models.filter(model => String(model.id).includes('embedding'));
}

function hasNonClientNameHeaders(headers) {
    return Object.keys(headers).some(key => !Object.hasOwn(CLIENT_NAME_HEADERS, key));
}

async function listOllama(request, credentials, fetchImpl, probeContext) {
    const rawCustomUrl = credentials.reverseProxy || String(request.body.apiUrl || '').trim();
    if (!rawCustomUrl) {
        if (probeContext.isDraftProbe) {
            throw new ProbeError(400, 'invalid_request', 'Ollama server URL is required.');
        }
        throw new Error('Ollama server URL is required.');
    }
    const base = credentials.reverseProxy
        ? resolveVectorReverseProxyUrl('ollama', credentials.reverseProxy)
        : normalizeProviderBaseUrl('ollama', rawCustomUrl);
    const url = new URL(urlJoin(base, '/api/tags'));
    /** @type {Record<string, string>} */
    const headers = {};
    if (probeContext.isDraftProbe && probeContext.draftNoAuth) {
        // Explicit anonymous draft probe: never consult saved secrets or additional headers.
    } else if (probeContext.isDraftProbe && probeContext.draftApiKey) {
        headers['Authorization'] = `Bearer ${probeContext.draftApiKey}`;
    } else if (credentials.reverseProxy && credentials.proxyPassword) {
        headers['Authorization'] = `Bearer ${credentials.proxyPassword}`;
    } else {
        if (probeContext.isDraftProbe) {
            await assertSavedSecretAllowedForUrl(request, {
                targetUrl: rawCustomUrl || base,
                alternateTargetUrl: resolveAlternateTargetUrl(rawCustomUrl, base),
                officialOrigin: '',
                mode: probeContext.mode,
            });
        }
        const strictSecretId = request?.body?.strict_secret_id === true || request?.body?.strict_secret_id === 'true';
        setAdditionalHeadersByType(headers, TEXTGEN_TYPES.OLLAMA, base, request.user.directories, parseRequestedSecretId(request) || credentials.secretId || null, strictSecretId);
        if (!probeContext.isDraftProbe && hasNonClientNameHeaders(headers)) {
            await assertSavedSecretAllowedForUrl(request, {
                targetUrl: rawCustomUrl || base,
                alternateTargetUrl: resolveAlternateTargetUrl(rawCustomUrl, base),
                officialOrigin: '',
                mode: probeContext.mode,
            });
        }
    }
    const data = await fetchJson(url.toString(), { headers, fetchImpl, probeContext });
    const items = Array.isArray(data?.models) ? data.models : [];
    return items
        .map(model => ({ id: String(model?.name || model?.model || '') }))
        .filter(model => model.id);
}

async function listOpenAICompatibleServer(request, credentials, type, fetchImpl, probeContext) {
    const rawCustomUrl = credentials.reverseProxy || String(request.body.apiUrl || '').trim();
    if (!rawCustomUrl) {
        if (probeContext.isDraftProbe) {
            throw new ProbeError(400, 'invalid_request', 'Server URL is required.');
        }
        throw new Error('Server URL is required.');
    }
    const base = credentials.reverseProxy
        ? resolveVectorReverseProxyUrl(type, credentials.reverseProxy)
        : normalizeProviderBaseUrl(type, rawCustomUrl);
    /** @type {Record<string, string>} */
    const headers = {};
    if (probeContext.isDraftProbe && probeContext.draftNoAuth) {
        // Explicit anonymous draft probe: never consult saved secrets or additional headers.
    } else if (probeContext.isDraftProbe && probeContext.draftApiKey) {
        headers['Authorization'] = `Bearer ${probeContext.draftApiKey}`;
    } else if (credentials.reverseProxy && credentials.proxyPassword) {
        headers['Authorization'] = `Bearer ${credentials.proxyPassword}`;
    } else {
        if (probeContext.isDraftProbe) {
            await assertSavedSecretAllowedForUrl(request, {
                targetUrl: rawCustomUrl || base,
                officialOrigin: '',
                mode: probeContext.mode,
            });
        }
        if (!credentials.reverseProxy) {
            const strictSecretId = request?.body?.strict_secret_id === true || request?.body?.strict_secret_id === 'true';
            setAdditionalHeadersByType(headers, type, base, request.user.directories, parseRequestedSecretId(request), strictSecretId);
            if (!probeContext.isDraftProbe && hasNonClientNameHeaders(headers)) {
                await assertSavedSecretAllowedForUrl(request, {
                    targetUrl: rawCustomUrl || base,
                    alternateTargetUrl: resolveAlternateTargetUrl(rawCustomUrl, base),
                    officialOrigin: '',
                    mode: probeContext.mode,
                });
            }
        }
    }
    const data = await fetchJson(`${trimV1(base)}/v1/models`, { headers, fetchImpl, probeContext });
    return mapOpenAIStyle(data);
}

async function listCustomRerank(request, credentials, fetchImpl, probeContext) {
    const base = credentials.reverseProxy || String(request.body.apiUrl || '').trim();
    if (!base) {
        if (probeContext.isDraftProbe) {
            throw new ProbeError(400, 'invalid_request', 'Rerank server URL is required.');
        }
        throw new Error('Rerank server URL is required.');
    }
    const url = new URL(base);
    url.pathname = url.pathname.replace(/\/rerank\/?$/, '').replace(/\/$/, '') + '/models';
    /** @type {Record<string, string>} */
    const headers = {};
    if (probeContext.isDraftProbe && probeContext.draftNoAuth) {
        // Explicit anonymous draft probe: never consult saved credentials.
    } else if (probeContext.isDraftProbe && probeContext.draftApiKey) {
        headers['Authorization'] = `Bearer ${probeContext.draftApiKey}`;
    } else if (credentials.proxyPassword) {
        headers['Authorization'] = `Bearer ${credentials.proxyPassword}`;
    } else {
        if (probeContext.isDraftProbe) {
            await assertSavedSecretAllowedForUrl(request, {
                targetUrl: base,
                officialOrigin: '',
                mode: probeContext.mode,
            });
        }
    }
    const data = await fetchJson(url.toString(), { headers, fetchImpl, probeContext });
    return mapOpenAIStyle(data);
}

/**
 * Lists models for an embedding or rerank profile.
 *
 * @param {object} options
 * @param {string} options.source Source id from the profile
 * @param {'embed'|'rerank'} [options.mode] Profile mode
 * @param {object} options.request Express request carrying the profile body
 * @param {typeof fetch} [options.fetchImpl] Fetch implementation
 * @param {AbortSignal} [options.signal] Optional abort signal
 * @returns {Promise<{id: string, name?: string}[]>}
 */
export async function listModels({ source, mode = 'embed', request, fetchImpl = fetch, signal }) {
    const { isDraftProbe, draftApiKey, draftNoAuth } = parseDraftProbeAuth(request, ['reverse_proxy', 'base_url', 'apiUrl']);
    const credentials = getCommonCredentials(request);

    const probeContext = {
        isDraftProbe,
        draftApiKey,
        draftNoAuth,
        signal,
        byteBudget: isDraftProbe ? { remaining: MAX_MODEL_LIST_BYTES } : null,
        mode,
    };

    try {
        switch (source) {
            case 'openai':
                return await listOpenAI(request, credentials, fetchImpl, probeContext);
            case 'cohere':
                return await listCohere(request, credentials, mode, fetchImpl, probeContext);
            case 'jina':
                return await listJina(request, credentials, mode, fetchImpl, probeContext);
            case 'mistral':
                return await listMistral(request, credentials, fetchImpl, probeContext);
            case 'togetherai':
                return await listTogether(request, credentials, fetchImpl, probeContext);
            case 'openrouter':
                return await listOpenRouter(request, credentials, fetchImpl, probeContext);
            case 'electronhub':
                return await listElectronHub(request, credentials, fetchImpl, probeContext);
            case 'chutes':
                return await listChutes(request, credentials, fetchImpl, probeContext);
            case 'nanogpt':
                return await listNanoGpt(request, credentials, fetchImpl, probeContext);
            case 'siliconflow':
                return await listSiliconFlow(request, credentials, fetchImpl, probeContext);
            case 'workers_ai':
                return await listWorkersAi(request, credentials, fetchImpl, probeContext);
            case 'palm':
                return await listMakerSuite(request, fetchImpl, probeContext);
            case 'vertexai':
                return await listVertexAi(request, fetchImpl, probeContext);
            case 'ollama':
                return await listOllama(request, credentials, fetchImpl, probeContext);
            case 'vllm':
                return await listOpenAICompatibleServer(request, credentials, TEXTGEN_TYPES.VLLM, fetchImpl, probeContext);
            case 'llamacpp':
                return await listOpenAICompatibleServer(request, credentials, TEXTGEN_TYPES.LLAMACPP, fetchImpl, probeContext);
            case 'custom':
                return await listCustomRerank(request, credentials, fetchImpl, probeContext);
            default:
                if (isDraftProbe) {
                    throw new ProbeError(400, 'unsupported_source', `Model list is not available for source "${source}".`);
                }
                throw new Error(`Model list is not available for source "${source}".`);
        }
    } catch (error) {
        if (isDraftProbe) {
            if (error instanceof SecretResolutionError) {
                throw new ProbeError(error.status, error.code, error.message);
            }
            throw classifyProbeError(error, signal);
        }
        throw error;
    }
}
