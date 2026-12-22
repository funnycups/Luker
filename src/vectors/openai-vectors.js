import rawFetch from 'node-fetch';
import { guardAbortedFetch } from '../util/node-fetch.js';
import { SECRET_KEYS, parseRequestedSecretId, parseStrictSecretId, resolveRequestSecret, resolveSecretValue } from '../secrets/manager.js';
import { NANOGPT_HOST } from '../nanogpt-host.js';
import { OPENROUTER_HEADERS } from '../constants.js';
import { attachInspectionEndpoint, getInspectionAbortSignal } from '../request-inspector.js';
import { buildValidatedSubdomainUrl, normalizeProviderBaseUrl } from '../util/base-url.js';
import { resolveReverseProxyUrl } from '../util/upstream-endpoint.js';
import { parseVectorJsonResponse, resolveVectorFetch } from './errors.js';

const fetch = guardAbortedFetch(rawFetch);

const SOURCES = {
    'togetherai': {
        secretKey: SECRET_KEYS.TOGETHERAI,
        url: 'https://api.together.xyz/v1',
        model: 'togethercomputer/m2-bert-80M-32k-retrieval',
        headers: {},
        processBody: () => {},
    },
    'mistral': {
        secretKey: SECRET_KEYS.MISTRALAI,
        url: 'https://api.mistral.ai/v1',
        model: 'mistral-embed',
        headers: {},
        processBody: () => {},
    },
    'openai': {
        secretKey: SECRET_KEYS.OPENAI,
        url: 'https://api.openai.com/v1',
        model: 'text-embedding-ada-002',
        headers: {},
        processBody: () => {},
    },
    'electronhub': {
        secretKey: SECRET_KEYS.ELECTRONHUB,
        url: 'https://api.electronhub.ai/v1',
        model: 'text-embedding-3-small',
        headers: {},
        processBody: () => {},
    },
    'openrouter': {
        secretKey: SECRET_KEYS.OPENROUTER,
        url: 'https://openrouter.ai/api/v1',
        model: 'openai/text-embedding-3-large',
        headers: { ...OPENROUTER_HEADERS },
        processBody: () => {},
    },
    'chutes': {
        secretKey: SECRET_KEYS.CHUTES,
        url: 'https://{{MODEL}}.chutes.ai/v1',
        model: 'chutes-qwen-qwen3-embedding-8b',
        headers: {},
        processBody: (body) => {
            body.model = null;
        },
    },
    'nanogpt': {
        secretKey: SECRET_KEYS.NANOGPT,
        url: `${NANOGPT_HOST}/api/v1`,
        model: 'text-embedding-3-small',
        headers: {},
        processBody: () => {},
    },
    'siliconflow': {
        secretKey: SECRET_KEYS.SILICONFLOW,
        url: 'https://api.siliconflow.com/v1',
        model: 'Qwen/Qwen3-Embedding-0.6B',
        headers: {},
        processBody: () => {},
    },
    'workers_ai': {
        secretKey: SECRET_KEYS.WORKERS_AI,
        url: '', // Constructed at runtime from account ID via urlOverride
        model: '@cf/baai/bge-m3',
        headers: {},
        processBody: () => {},
    },
};

/**
 * Gets the vector for the given text batch from an OpenAI compatible endpoint.
 * @param {string[]} texts - The array of texts to get the vector for
 * @param {string} source - The source of the vector
 * @param {import('../users.js').UserDirectoryList} directories - The directories object for the user
 * @param {string} model - The model to use for the embedding
 * @param {object} [sourceSettings] - Resolved source settings; may include `urlOverride`, `reverseProxy`, `proxyPassword`, `secretId`
 * @param {import('express').Request} [request] - Inspector-carrying request (null skips inspection attach)
 * @returns {Promise<number[][]>} - The array of vectors for the texts
 */
export async function getOpenAIBatchVector(texts, source, directories, model = '', sourceSettings = null, request = null) {
    const config = SOURCES[source];

    if (!config) {
        console.error('Unknown source', source);
        throw new Error('Unknown source');
    }

    const settings = sourceSettings || {};
    const urlOverride = typeof settings.urlOverride === 'string' && settings.urlOverride.trim()
        ? settings.urlOverride.trim()
        : null;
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

    const modelName = model || config.model;

    let url;
    if (reverseProxy) {
        url = resolveReverseProxyUrl(source, reverseProxy);
    } else if (rawBaseUrl) {
        url = normalizeProviderBaseUrl(source, rawBaseUrl);
    } else if (urlOverride) {
        url = normalizeProviderBaseUrl(source, urlOverride);
    } else if (config.url?.includes('{{MODEL}}')) {
        url = buildValidatedSubdomainUrl({
            subdomain: modelName,
            suffix: '.chutes.ai',
            path: '/v1',
            allowMultipleLabels: true,
            fieldName: 'Chutes model',
        });
    } else {
        url = config.url;
    }

    if (!url) {
        throw new Error(`No API URL configured for source ${source}`);
    }

    const body = {
        input: texts,
        model: modelName,
    };

    if (typeof config.processBody === 'function') {
        config.processBody(body);
    }

    const embeddingsUrl = `${url}/embeddings`;
    if (request) attachInspectionEndpoint(request, embeddingsUrl, key || '', body);

    const fetchImpl = resolveVectorFetch(fetch, request);
    const response = await fetchImpl(embeddingsUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(key ? { 'Authorization': `Bearer ${key}` } : {}),
            ...config.headers,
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

    if (!Array.isArray(data?.data)) {
        console.warn('API response was not an array');
        throw new Error('API response was not an array');
    }

    // Sort data by x.index to ensure the order is correct
    data.data.sort((a, b) => a.index - b.index);

    const vectors = data.data.map(x => x.embedding);
    return vectors;
}

/**
 * Gets the vector for the given text from an OpenAI compatible endpoint.
 * @param {string} text - The text to get the vector for
 * @param {string} source - The source of the vector
 * @param {import('../users.js').UserDirectoryList} directories - The directories object for the user
 * @param {string} model - The model to use for the embedding
 * @param {object} [sourceSettings] - Resolved source settings; may include `urlOverride`, `reverseProxy`, `proxyPassword`, `secretId`
 * @param {import('express').Request} [request] - Inspector-carrying request
 * @returns {Promise<number[]>} - The vector for the text
 */
export async function getOpenAIVector(text, source, directories, model = '', sourceSettings = null, request = null) {
    const vectors = await getOpenAIBatchVector([text], source, directories, model, sourceSettings, request);
    return vectors[0];
}
