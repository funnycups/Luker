import rawFetch from 'node-fetch';
import { guardAbortedFetch } from '../util/node-fetch.js';
import { SECRET_KEYS, parseRequestedSecretId, parseStrictSecretId, resolveRequestSecret, resolveSecretValue } from '../secrets/manager.js';
import { attachInspectionEndpoint, getInspectionAbortSignal } from '../request-inspector.js';
import { resolveReverseProxyUrl } from '../util/upstream-endpoint.js';
import { parseVectorJsonResponse, resolveVectorFetch } from './errors.js';

const fetch = guardAbortedFetch(rawFetch);

const SOURCES = {
    'nomicai': {
        secretKey: SECRET_KEYS.NOMICAI,
        url: 'https://api-atlas.nomic.ai/v1/embedding/text',
        model: 'nomic-embed-text-v1.5',
    },
};

/**
 * Gets the vector for the given text batch from NomicAI.
 * @param {string[]} texts - The array of texts to get the vector for
 * @param {string} source - The source of the vector
 * @param {import('../users.js').UserDirectoryList} directories - The directories object for the user
 * @param {object} [sourceSettings] - Resolved source settings; may include `reverseProxy`, `proxyPassword`, `secretId`
 * @param {import('express').Request} [request] - Inspector-carrying request
 * @returns {Promise<number[][]>} - The array of vectors for the texts
 */
export async function getNomicAIBatchVector(texts, source, directories, sourceSettings = null, request = null) {
    const config = SOURCES[source];

    if (!config) {
        console.error('Unknown source', source);
        throw new Error('Unknown source');
    }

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
            ? resolveRequestSecret(request, config.secretKey, {
                ...(secretId ? { secretId } : {}),
                ...(strictSecretId ? { strictSecretId: true } : {}),
            })
            : resolveSecretValue({ directories, key: config.secretKey, secretId, strictSecretId });
    }

    const hasCustomUrl = Boolean(reverseProxy || rawBaseUrl);
    if (!key && !hasCustomUrl) {
        console.warn('No API key found');
        throw new Error('No API key found');
    }

    let url;
    if (reverseProxy) {
        url = resolveReverseProxyUrl(source, reverseProxy);
    } else if (rawBaseUrl) {
        const trimmedBase = rawBaseUrl.replace(/\/+$/, '');
        url = trimmedBase.endsWith('/embedding/text') ? trimmedBase : `${trimmedBase}/embedding/text`;
    } else {
        url = config.url;
    }

    const body = {
        texts: texts,
        model: config.model,
    };

    if (request) attachInspectionEndpoint(request, url, key || '', body);

    const fetchImpl = resolveVectorFetch(fetch, request);
    const response = await fetchImpl(url, {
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
    const data = await parseVectorJsonResponse(response, source);
    if (!Array.isArray(data?.embeddings)) {
        console.warn('API response was not an array');
        throw new Error('API response was not an array');
    }

    return data.embeddings;
}

/**
 * Gets the vector for the given text from NomicAI.
 * @param {string} text - The text to get the vector for
 * @param {string} source - The source of the vector
 * @param {import('../users.js').UserDirectoryList} directories - The directories object for the user
 * @param {object} [sourceSettings] - Resolved source settings
 * @param {import('express').Request} [request] - Inspector-carrying request
 * @returns {Promise<number[]>} - The vector for the text
 */
export async function getNomicAIVector(text, source, directories, sourceSettings = null, request = null) {
    const vectors = await getNomicAIBatchVector([text], source, directories, sourceSettings, request);
    return vectors[0];
}
