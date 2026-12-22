import rawFetch from 'node-fetch';
import urlJoin from 'url-join';
import { guardAbortedFetch } from '../util/node-fetch.js';

const fetch = guardAbortedFetch(rawFetch);
import { setAdditionalHeadersByType } from '../additional-headers.js';
import { TEXTGEN_TYPES } from '../constants.js';
import { attachInspectionEndpoint, getInspectionAbortSignal } from '../request-inspector.js';
import { parseRequestedSecretId } from '../secrets/manager.js';
import { normalizeProviderBaseUrl } from '../util/base-url.js';
import { resolveReverseProxyUrl } from '../util/upstream-endpoint.js';
import { parseVectorJsonResponse, resolveVectorFetch } from './errors.js';

/**
 * Gets the vector for the given text from Ollama
 * @param {string[]} texts - The array of texts to get the vectors for
 * @param {string} apiUrl - The API URL
 * @param {string} model - The model to use
 * @param {boolean} keep - Keep the model loaded in memory
 * @param {import('../users.js').UserDirectoryList} directories - The directories object for the user
 * @param {object} [sourceSettings] - Resolved source settings; may include `secretId`, `reverseProxy`, `proxyPassword`
 * @param {import('express').Request} [request] - Inspector-carrying request
 * @returns {Promise<number[][]>} - The array of vectors for the texts
 */
export async function getOllamaBatchVector(texts, apiUrl, model, keep, directories, sourceSettings = null, request = null) {
    const settings = sourceSettings || {};
    const reverseProxy = typeof settings.reverseProxy === 'string' ? settings.reverseProxy.trim() : '';
    const proxyPassword = typeof settings.proxyPassword === 'string' ? settings.proxyPassword : '';
    const secretId = (typeof settings.secretId === 'string' && settings.secretId.trim()
        ? settings.secretId.trim()
        : (request ? parseRequestedSecretId(request) : '')) || null;
    const strictSecretId = Boolean(
        settings.strictSecretId
        || settings.strict_secret_id
        || request?.body?.strict_secret_id === true
        || request?.body?.strict_secret_id === 'true',
    );

    const baseUrl = reverseProxy
        ? resolveReverseProxyUrl('ollama', reverseProxy)
        : normalizeProviderBaseUrl('ollama', apiUrl);
    const url = new URL(urlJoin(baseUrl, '/api/embed'));

    const headers = {};
    if (reverseProxy && proxyPassword) {
        headers['Authorization'] = `Bearer ${proxyPassword}`;
    } else {
        setAdditionalHeadersByType(headers, TEXTGEN_TYPES.OLLAMA, baseUrl, directories, secretId, strictSecretId);
    }

    const body = {
        input: texts,
        model: model,
        keep_alive: keep ? -1 : undefined,
        truncate: true,
    };

    const authForFingerprint = headers['Authorization'] || '';
    if (request) attachInspectionEndpoint(request, url.toString(), String(authForFingerprint), body);

    const fetchImpl = resolveVectorFetch(fetch, request);
    const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...headers,
        },
        body: JSON.stringify(body),
        signal: getInspectionAbortSignal(request),
    });

    if (!response.ok) {
        const responseText = await response.text();
        throw new Error(`Ollama: Failed to get batch vectors: ${response.statusText} ${responseText}`);
    }

    /** @type {any} */
    const data = await parseVectorJsonResponse(response, 'ollama');

    if (!Array.isArray(data?.embeddings)) {
        throw new Error('API response was not an array');
    }

    return data.embeddings;
}

/**
 * Gets the vector for the given text from Ollama
 * @param {string} text - The text to get the vector for
 * @param {string} apiUrl - The API URL
 * @param {string} model - The model to use
 * @param {boolean} keep - Keep the model loaded in memory
 * @param {import('../users.js').UserDirectoryList} directories - The directories object for the user
 * @param {object} [sourceSettings] - Resolved source settings
 * @param {import('express').Request} [request] - Inspector-carrying request
 * @returns {Promise<number[]>} - The vector for the text
 */
export async function getOllamaVector(text, apiUrl, model, keep, directories, sourceSettings = null, request = null) {
    const vectors = await getOllamaBatchVector([text], apiUrl, model, keep, directories, sourceSettings, request);
    return vectors[0];
}
