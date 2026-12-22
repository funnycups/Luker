import rawFetch from 'node-fetch';
import { guardAbortedFetch } from '../util/node-fetch.js';
import { SECRET_KEYS, parseRequestedSecretId, parseStrictSecretId, resolveRequestSecret, resolveSecretValue } from '../secrets/manager.js';
import { attachInspectionEndpoint, getInspectionAbortSignal } from '../request-inspector.js';
import { normalizeProviderBaseUrl } from '../util/base-url.js';
import { resolveReverseProxyUrl } from '../util/upstream-endpoint.js';
import { parseVectorJsonResponse, resolveVectorFetch } from './errors.js';

const fetch = guardAbortedFetch(rawFetch);

const DEFAULT_JINA_URL = 'https://api.jina.ai/v1';

/**
 * Gets the vector for the given text batch from Jina AI endpoint.
 * @param {string[]} texts - The array of texts to get the vector for
 * @param {boolean} isQuery - If the text is a query for embedding search
 * @param {import('../users.js').UserDirectoryList} directories - The directories object for the user
 * @param {string} model - The model to use for the embedding
 * @param {object} options - Additional options (late_chunking, dimensions, task)
 * @param {object} [sourceSettings] - Resolved source settings; may include `reverseProxy`, `proxyPassword`, `secretId`
 * @param {import('express').Request} [request] - Inspector-carrying request
 * @returns {Promise<number[][]>} - The array of vectors for the texts
 */
export async function getJinaBatchVector(texts, isQuery, directories, model, options = {}, sourceSettings = null, request = null) {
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
            ? resolveRequestSecret(request, SECRET_KEYS.JINA, {
                ...(secretId ? { secretId } : {}),
                ...(strictSecretId ? { strictSecretId: true } : {}),
            })
            : resolveSecretValue({ directories, key: SECRET_KEYS.JINA, secretId, strictSecretId });
    }

    const hasCustomUrl = Boolean(reverseProxy || rawBaseUrl);
    if (!key && !hasCustomUrl) {
        console.warn('No API key found');
        throw new Error('No API key found');
    }

    const baseUrl = reverseProxy
        ? resolveReverseProxyUrl('jina', reverseProxy)
        : normalizeProviderBaseUrl('jina', rawBaseUrl || DEFAULT_JINA_URL);

    const requestBody = {
        model: model,
        input: texts,
    };

    // Add task parameter based on isQuery if not explicitly provided
    if (options.task !== undefined && options.task !== null) {
        requestBody.task = options.task;
    } else {
        requestBody.task = isQuery ? 'retrieval.query' : 'retrieval.passage';
    }

    // Add optional parameters only if they have meaningful values
    if (options.late_chunking !== undefined && options.late_chunking !== null) {
        requestBody.late_chunking = options.late_chunking;
    }

    if (options.dimensions !== undefined && options.dimensions !== null && options.dimensions > 0) {
        requestBody.dimensions = options.dimensions;
    }

    if (options.normalized !== undefined && options.normalized !== null) {
        requestBody.normalized = options.normalized;
    }

    if (options.truncate !== undefined && options.truncate !== null) {
        requestBody.truncate = options.truncate;
    }

    if (options.embedding_type !== undefined && options.embedding_type !== null) {
        requestBody.embedding_type = options.embedding_type;
    }

    const embedUrl = `${baseUrl}/embeddings`;
    if (request) attachInspectionEndpoint(request, embedUrl, key || '', requestBody);

    const fetchImpl = resolveVectorFetch(fetch, request);
    const response = await fetchImpl(embedUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify(requestBody),
        signal: getInspectionAbortSignal(request),
    });
    if (!response.ok) {
        const text = await response.text();
        console.warn('API request failed', response.statusText, text);
        throw new Error('API request failed');
    }

    /** @type {any} */
    const data = await parseVectorJsonResponse(response, 'jina');
    if (!Array.isArray(data?.data)) {
        console.warn('API response was not an array');
        throw new Error('API response was not an array');
    }

    return data.data.map(item => item.embedding);
}

/**
 * Gets the vector for the given text from Jina AI endpoint.
 * @param {string} text - The text to get the vector for
 * @param {boolean} isQuery - If the text is a query for embedding search
 * @param {import('../users.js').UserDirectoryList} directories - The directories object for the user
 * @param {string} model - The model to use for the embedding
 * @param {object} options - Additional options (late_chunking, dimensions, task)
 * @param {object} [sourceSettings] - Resolved source settings
 * @param {import('express').Request} [request] - Inspector-carrying request
 * @returns {Promise<number[]>} - The vector for the text
 */
export async function getJinaVector(text, isQuery, directories, model, options = {}, sourceSettings = null, request = null) {
    const vectors = await getJinaBatchVector([text], isQuery, directories, model, options, sourceSettings, request);
    return vectors[0];
}
