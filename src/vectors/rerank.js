import rawFetch from 'node-fetch';
import { guardAbortedFetch } from '../util/node-fetch.js';
import { SECRET_KEYS, parseRequestedSecretId, parseStrictSecretId, resolveRequestSecret, resolveSecretValue } from '../secrets/manager.js';
import { attachInspectionEndpoint, getInspectionAbortSignal } from '../request-inspector.js';
import { normalizeProviderBaseUrl } from '../util/base-url.js';
import { resolveReverseProxyUrl } from '../util/upstream-endpoint.js';
import { parseVectorJsonResponse, resolveVectorFetch } from './errors.js';

const fetch = guardAbortedFetch(rawFetch);

const DEFAULT_COHERE_URL = 'https://api.cohere.ai/v2';
const DEFAULT_JINA_URL = 'https://api.jina.ai/v1';

/**
 * @typedef {object} RerankSettings
 * @property {string} model
 * @property {string} [apiUrl] Legacy custom-source URL (kept for backward compat)
 * @property {string} [apiKey] Legacy custom-source API key (kept for backward compat)
 * @property {string} [reverseProxy] Triplet: optional URL override for cohere/jina/custom
 * @property {string} [proxyPassword] Triplet: API key when reverseProxy is set
 * @property {string} [secretId] Triplet: secret store id for cohere/jina default-URL flow
 */

/**
 * Reranks documents using the specified source.
 * @param {string} source - The rerank source (cohere, jina, custom)
 * @param {RerankSettings} settings - Rerank settings
 * @param {string} query - The query text
 * @param {Array<{text: string, index: number, hash: number, score?: number}>} documents - Documents to rerank
 * @param {number} topK - Number of top results to return
 * @param {import('../users.js').UserDirectoryList} directories - User directories
 * @param {import('express').Request} [request] - Inspector-carrying request
 * @returns {Promise<Array<{text: string, index: number, hash: number, score: number, relevance_score: number}>>} Reranked documents
 */
export async function rerank(source, settings, query, documents, topK, directories, request = null) {
    switch (source) {
        case 'cohere':
            return rerankCohere(settings, query, documents, topK, directories, request);
        case 'jina':
            return rerankJina(settings, query, documents, topK, directories, request);
        case 'custom':
            return rerankCustom(settings, query, documents, topK, directories, request);
        default:
            throw new Error(`Unknown rerank source: ${source}`);
    }
}

function resolveTriplet(settings, request = null) {
    const reverseProxy = typeof settings?.reverseProxy === 'string' ? settings.reverseProxy.trim() : '';
    const baseUrl = typeof settings?.baseUrl === 'string' && settings.baseUrl.trim()
        ? settings.baseUrl.trim()
        : (typeof settings?.base_url === 'string' && settings.base_url.trim()
            ? settings.base_url.trim()
            : (typeof request?.body?.base_url === 'string' && request.body.base_url.trim()
                ? request.body.base_url.trim()
                : ''));
    const proxyPassword = typeof settings?.proxyPassword === 'string' ? settings.proxyPassword : '';
    const secretId = reverseProxy
        ? ''
        : (settings?.secretId || (request ? parseRequestedSecretId(request) : ''));
    const strictSecretId = !reverseProxy && (
        parseStrictSecretId(settings?.strictSecretId)
        || parseStrictSecretId(settings?.strict_secret_id)
        || parseStrictSecretId(request)
    );
    return { reverseProxy, baseUrl, proxyPassword, secretId, strictSecretId };
}

/**
 * Reranks using Cohere Rerank API v2.
 * @param {RerankSettings} settings
 */
async function rerankCohere(settings, query, documents, topK, directories, request = null) {
    const { reverseProxy, baseUrl: customBaseUrl, proxyPassword, secretId, strictSecretId } = resolveTriplet(settings, request);
    const key = reverseProxy
        ? proxyPassword
        : (request?.user?.directories
            ? resolveRequestSecret(request, SECRET_KEYS.COHERE, {
                ...(secretId ? { secretId } : {}),
                ...(strictSecretId ? { strictSecretId: true } : {}),
            })
            : resolveSecretValue({ directories, key: SECRET_KEYS.COHERE, secretId, strictSecretId }));
    const hasCustomUrl = Boolean(reverseProxy || customBaseUrl);
    if (!key && !hasCustomUrl) {
        throw new Error('No Cohere API key found for reranking');
    }

    const baseUrl = reverseProxy
        ? resolveReverseProxyUrl('cohere', reverseProxy)
        : normalizeProviderBaseUrl('cohere', customBaseUrl || DEFAULT_COHERE_URL);
    const rerankUrl = `${baseUrl}/rerank`;
    const body = {
        model: settings.model || 'rerank-v3.5',
        query: query,
        documents: documents.map(d => d.text),
        top_n: topK,
    };

    if (request) attachInspectionEndpoint(request, rerankUrl, key || '', body);

    const fetchImpl = resolveVectorFetch(fetch, request);
    const response = await fetchImpl(rerankUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(key ? { 'Authorization': `Bearer ${key}` } : {}),
        },
        body: JSON.stringify(body),
        signal: getInspectionAbortSignal(request),
    });

    if (!response.ok) {
        const text = await response.text();
        console.error('Cohere rerank failed:', response.status, text);
        throw new Error(`Cohere rerank failed: ${response.statusText}`);
    }

    const data = await parseVectorJsonResponse(response, 'cohere');
    return data.results.map(r => ({
        ...documents[r.index],
        relevance_score: r.relevance_score,
    }));
}

/**
 * Reranks using Jina Rerank API.
 * @param {RerankSettings} settings
 */
async function rerankJina(settings, query, documents, topK, directories, request = null) {
    const { reverseProxy, baseUrl: customBaseUrl, proxyPassword, secretId, strictSecretId } = resolveTriplet(settings, request);
    const key = reverseProxy
        ? proxyPassword
        : (request?.user?.directories
            ? resolveRequestSecret(request, SECRET_KEYS.JINA, {
                ...(secretId ? { secretId } : {}),
                ...(strictSecretId ? { strictSecretId: true } : {}),
            })
            : resolveSecretValue({ directories, key: SECRET_KEYS.JINA, secretId, strictSecretId }));
    const hasCustomUrl = Boolean(reverseProxy || customBaseUrl);
    if (!key && !hasCustomUrl) {
        throw new Error('No Jina API key found for reranking');
    }

    const baseUrl = reverseProxy
        ? resolveReverseProxyUrl('jina', reverseProxy)
        : normalizeProviderBaseUrl('jina', customBaseUrl || DEFAULT_JINA_URL);
    const rerankUrl = `${baseUrl}/rerank`;
    const body = {
        model: settings.model || 'jina-reranker-v2-base-multilingual',
        query: query,
        documents: documents.map(d => d.text),
        top_n: topK,
    };

    if (request) attachInspectionEndpoint(request, rerankUrl, key || '', body);

    const fetchImpl = resolveVectorFetch(fetch, request);
    const response = await fetchImpl(rerankUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(key ? { 'Authorization': `Bearer ${key}` } : {}),
        },
        body: JSON.stringify(body),
        signal: getInspectionAbortSignal(request),
    });

    if (!response.ok) {
        const text = await response.text();
        console.error('Jina rerank failed:', response.status, text);
        throw new Error(`Jina rerank failed: ${response.statusText}`);
    }

    const data = await parseVectorJsonResponse(response, 'jina');
    return data.results.map(r => ({
        ...documents[r.index],
        relevance_score: r.relevance_score,
    }));
}

/**
 * Reranks using a custom OpenAI-compatible rerank endpoint.
 * Triplet form: `reverseProxy` is the URL, `proxyPassword` is the API key.
 * Legacy fallback: `apiUrl`/`apiKey` body fields.
 * Expects Cohere-compatible request/response format.
 * @param {RerankSettings} settings
 */
async function rerankCustom(settings, query, documents, topK, directories, request = null) {
    const { reverseProxy, proxyPassword } = resolveTriplet(settings);
    const apiUrl = reverseProxy
        ? resolveReverseProxyUrl('custom_rerank', reverseProxy)
        : normalizeProviderBaseUrl('custom_rerank', settings.apiUrl || '');
    const apiKey = reverseProxy ? proxyPassword : (settings.apiKey || '');

    if (!apiUrl) {
        throw new Error('No API URL provided for custom reranking');
    }

    const headers = {
        'Content-Type': 'application/json',
    };

    if (apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const url = new URL(apiUrl);
    // Append /rerank if the URL doesn't already end with it
    if (!url.pathname.endsWith('/rerank')) {
        url.pathname = url.pathname.replace(/\/$/, '') + '/rerank';
    }

    const body = {
        model: settings.model || '',
        query: query,
        documents: documents.map(d => d.text),
        top_n: topK,
    };

    if (request) attachInspectionEndpoint(request, url.toString(), apiKey || '', body);

    const fetchImpl = resolveVectorFetch(fetch, request);
    const response = await fetchImpl(url.toString(), {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(body),
        signal: getInspectionAbortSignal(request),
    });

    if (!response.ok) {
        const text = await response.text();
        console.error('Custom rerank failed:', response.status, text);
        throw new Error(`Custom rerank failed: ${response.statusText}`);
    }

    const data = await parseVectorJsonResponse(response, 'custom');
    return data.results.map(r => ({
        ...documents[r.index],
        relevance_score: r.relevance_score,
    }));
}
