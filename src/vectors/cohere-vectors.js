import rawFetch from 'node-fetch';
import { guardAbortedFetch } from '../util/node-fetch.js';
import { SECRET_KEYS, parseRequestedSecretId, parseStrictSecretId, resolveRequestSecret, resolveSecretValue } from '../secrets/manager.js';
import { attachInspectionEndpoint, getInspectionAbortSignal } from '../request-inspector.js';
import { normalizeProviderBaseUrl } from '../util/base-url.js';
import { resolveReverseProxyUrl } from '../util/upstream-endpoint.js';
import { parseVectorJsonResponse, resolveVectorFetch } from './errors.js';

const fetch = guardAbortedFetch(rawFetch);

const DEFAULT_COHERE_URL = 'https://api.cohere.ai/v2';

/**
 * Gets the vector for the given text batch from Cohere.
 * @param {string[]} texts - The array of texts to get the vector for
 * @param {boolean} isQuery - If the text is a query for embedding search
 * @param {import('../users.js').UserDirectoryList} directories - The directories object for the user
 * @param {string} model - The model to use for the embedding
 * @param {object} [sourceSettings] - Resolved source settings; may include `reverseProxy`, `proxyPassword`, `secretId`
 * @param {import('express').Request} [request] - Inspector-carrying request
 * @returns {Promise<number[][]>} - The array of vectors for the texts
 */
export async function getCohereBatchVector(texts, isQuery, directories, model, sourceSettings = null, request = null) {
    const settings = sourceSettings || {};
    const reverseProxy = typeof settings.reverseProxy === 'string' ? settings.reverseProxy.trim() : '';
    const rawBaseUrl = typeof settings.baseUrl === 'string' && settings.baseUrl.trim()
        ? settings.baseUrl.trim()
        : (typeof settings.base_url === 'string' && settings.base_url.trim()
            ? settings.base_url.trim()
            : (typeof request?.body?.base_url === 'string' && request.body.base_url.trim()
                ? request.body.base_url.trim()
                : ''));
    const proxyPassword = typeof settings.proxyPassword === 'string' ? settings.proxyPassword : '';

    let key;
    if (reverseProxy) {
        key = proxyPassword;
    } else {
        const secretId = settings.secretId || (request ? parseRequestedSecretId(request) : '');
        const strictSecretId = parseStrictSecretId(settings.strictSecretId)
            || parseStrictSecretId(settings.strict_secret_id)
            || parseStrictSecretId(request);
        key = request?.user?.directories
            ? resolveRequestSecret(request, SECRET_KEYS.COHERE, {
                ...(secretId ? { secretId } : {}),
                ...(strictSecretId ? { strictSecretId: true } : {}),
            })
            : resolveSecretValue({ directories, key: SECRET_KEYS.COHERE, secretId, strictSecretId });
    }

    const hasCustomUrl = Boolean(reverseProxy || rawBaseUrl);
    if (!key && !hasCustomUrl) {
        console.warn('No API key found');
        throw new Error('No API key found');
    }

    const baseUrl = reverseProxy
        ? resolveReverseProxyUrl('cohere', reverseProxy)
        : normalizeProviderBaseUrl('cohere', rawBaseUrl || DEFAULT_COHERE_URL);
    const embedUrl = `${baseUrl}/embed`;
    const body = {
        texts: texts,
        model: model,
        embedding_types: ['float'],
        input_type: isQuery ? 'search_query' : 'search_document',
        truncate: 'END',
    };

    if (request) attachInspectionEndpoint(request, embedUrl, key || '', body);

    const fetchImpl = resolveVectorFetch(fetch, request);
    const response = await fetchImpl(embedUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify(body),
        signal: getInspectionAbortSignal(request),
    });

    if (!response.ok) {
        const text = await response.text();
        console.warn('API request failed', response.statusText, text);
        throw new Error('API request failed');
    }

    /** @type {any} */
    const data = await parseVectorJsonResponse(response, 'cohere');
    if (!Array.isArray(data?.embeddings?.float)) {
        console.warn('API response was not an array');
        throw new Error('API response was not an array');
    }

    return data.embeddings.float;
}

/**
 * Gets the vector for the given text from Cohere.
 * @param {string} text - The text to get the vector for
 * @param {boolean} isQuery - If the text is a query for embedding search
 * @param {import('../users.js').UserDirectoryList} directories - The directories object for the user
 * @param {string} model - The model to use for the embedding
 * @param {object} [sourceSettings] - Resolved source settings
 * @param {import('express').Request} [request] - Inspector-carrying request
 * @returns {Promise<number[]>} - The vector for the text
 */
export async function getCohereVector(text, isQuery, directories, model, sourceSettings = null, request = null) {
    const vectors = await getCohereBatchVector([text], isQuery, directories, model, sourceSettings, request);
    return vectors[0];
}
