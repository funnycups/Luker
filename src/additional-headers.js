import { TEXTGEN_TYPES, OPENROUTER_HEADERS, FEATHERLESS_HEADERS, CLIENT_NAME_HEADERS } from './constants.js';
import { SECRET_KEYS, parseRequestedSecretId, resolveSecretValue } from './secrets/manager.js';
import { getConfigValue } from './util.js';

/**
 * Gets the headers for the Mancer API.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @returns {object} Headers for the request
 */
function getMancerHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.MANCER, secretId, strictSecretId });

    return apiKey ? ({
        'X-API-KEY': apiKey,
        'Authorization': `Bearer ${apiKey}`,
    }) : {};
}

/**
 * Gets the headers for the TogetherAI API.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getTogetherAIHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.TOGETHERAI, secretId, strictSecretId });

    return apiKey ? ({
        'Authorization': `Bearer ${apiKey}`,
    }) : {};
}

/**
 * Gets the headers for the InfermaticAI API.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getInfermaticAIHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.INFERMATICAI, secretId, strictSecretId });

    return apiKey ? ({
        'Authorization': `Bearer ${apiKey}`,
    }) : {};
}

/**
 * Gets the headers for the DreamGen API.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getDreamGenHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.DREAMGEN, secretId, strictSecretId });

    return apiKey ? ({
        'Authorization': `Bearer ${apiKey}`,
    }) : {};
}

/**
 * Gets the headers for the OpenRouter API.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getOpenRouterHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.OPENROUTER, secretId, strictSecretId });
    const baseHeaders = { ...OPENROUTER_HEADERS };

    return apiKey ? Object.assign(baseHeaders, { 'Authorization': `Bearer ${apiKey}` }) : baseHeaders;
}

/**
 * Gets the headers for the vLLM API.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getVllmHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.VLLM, secretId, strictSecretId });

    return apiKey ? ({
        'Authorization': `Bearer ${apiKey}`,
    }) : {};
}

/**
 * Gets the headers for the Aphrodite API.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getAphroditeHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.APHRODITE, secretId, strictSecretId });

    return apiKey ? ({
        'X-API-KEY': apiKey,
        'Authorization': `Bearer ${apiKey}`,
    }) : {};
}

/**
 * Gets the headers for the Tabby API.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getTabbyHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.TABBY, secretId, strictSecretId });

    return apiKey ? ({
        'x-api-key': apiKey,
        'Authorization': `Bearer ${apiKey}`,
    }) : {};
}

/**
 * Gets the headers for the LlamaCPP API.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getLlamaCppHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.LLAMACPP, secretId, strictSecretId });

    return apiKey ? ({
        'Authorization': `Bearer ${apiKey}`,
    }) : {};
}

/**
 * Gets the headers for the Ooba API.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getOobaHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.OOBA, secretId, strictSecretId });

    return apiKey ? ({
        'Authorization': `Bearer ${apiKey}`,
    }) : {};
}

/**
 * Gets the headers for the KoboldCpp API.
 * @param {import('./users.js').UserDirectoryList} directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getKoboldCppHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.KOBOLDCPP, secretId, strictSecretId });

    return apiKey ? ({
        'Authorization': `Bearer ${apiKey}`,
    }) : {};
}

/**
 * Gets the headers for the Featherless API.
 * @param {import('./users.js').UserDirectoryList} directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getFeatherlessHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.FEATHERLESS, secretId, strictSecretId });
    const baseHeaders = { ...FEATHERLESS_HEADERS };

    return apiKey ? Object.assign(baseHeaders, { 'Authorization': `Bearer ${apiKey}` }) : baseHeaders;
}

/**
 * Gets the headers for the HuggingFace API.
 * @param {import('./users.js').UserDirectoryList} directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getHuggingFaceHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.HUGGINGFACE, secretId, strictSecretId });

    return apiKey ? ({
        'Authorization': `Bearer ${apiKey}`,
    }) : {};
}

/**
 * Gets the headers for the Generic text completion API.
 * @param {import('./users.js').UserDirectoryList} directories
 * @param {string|null} secretId Secret ID for the request (optional, used to determine which secret to use)
 * @param {boolean} [strictSecretId=false]
 * @returns {object} Headers for the request
 */
function getGenericHeaders(directories, secretId = null, strictSecretId = false) {
    const apiKey = resolveSecretValue({ directories, key: SECRET_KEYS.GENERIC, secretId, strictSecretId });

    return apiKey ? ({
        'Authorization': `Bearer ${apiKey}`,
    }) : {};
}

/**
 * Adds the client name headers that the request doesn't already have. Names are
 * compared without case, so a header the user set as `user-agent` replaces ours
 * rather than being joined with it.
 * @param {object} requestHeaders Request headers, changed in place
 * @returns {object} The same headers
 */
export function addClientNameHeaders(requestHeaders) {
    const present = new Set(Object.keys(requestHeaders).map((name) => name.toLowerCase()));

    for (const [name, value] of Object.entries(CLIENT_NAME_HEADERS)) {
        if (!present.has(name.toLowerCase())) {
            requestHeaders[name] = value;
        }
    }

    return requestHeaders;
}

export function getOverrideHeaders(urlHost) {
    const requestOverrides = getConfigValue('requestOverrides', []);
    const overrideHeaders = requestOverrides?.find((e) => e.hosts?.includes(urlHost))?.headers;
    if (overrideHeaders && urlHost) {
        return overrideHeaders;
    } else {
        return {};
    }
}

const HEADER_GETTERS = {
    [TEXTGEN_TYPES.MANCER]: getMancerHeaders,
    [TEXTGEN_TYPES.VLLM]: getVllmHeaders,
    [TEXTGEN_TYPES.APHRODITE]: getAphroditeHeaders,
    [TEXTGEN_TYPES.TABBY]: getTabbyHeaders,
    [TEXTGEN_TYPES.TOGETHERAI]: getTogetherAIHeaders,
    [TEXTGEN_TYPES.OOBA]: getOobaHeaders,
    [TEXTGEN_TYPES.INFERMATICAI]: getInfermaticAIHeaders,
    [TEXTGEN_TYPES.DREAMGEN]: getDreamGenHeaders,
    [TEXTGEN_TYPES.OPENROUTER]: getOpenRouterHeaders,
    [TEXTGEN_TYPES.KOBOLDCPP]: getKoboldCppHeaders,
    [TEXTGEN_TYPES.LLAMACPP]: getLlamaCppHeaders,
    [TEXTGEN_TYPES.FEATHERLESS]: getFeatherlessHeaders,
    [TEXTGEN_TYPES.HUGGINGFACE]: getHuggingFaceHeaders,
    [TEXTGEN_TYPES.GENERIC]: getGenericHeaders,
};

/**
 * Sets additional headers for the request.
 * @param {import('express').Request} request Original request body
 * @param {object} args New request arguments
 * @param {string|null} server API server for new request
 */
export function setAdditionalHeaders(request, args, server) {
    const apiType = request.body?.api_type;
    const secretId = Object.hasOwn(HEADER_GETTERS, apiType) ? parseRequestedSecretId(request) : null;
    const strictSecretId = request?.body?.strict_secret_id === true || request?.body?.strict_secret_id === 'true';
    setAdditionalHeadersByType(args.headers, apiType, server, request.user.directories, secretId, strictSecretId);
}

/**
 *
 * @param {object} requestHeaders Request headers
 * @param {string|null} type API type
 * @param {string|null} server API server for new request
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string|null} secretId Secret ID for the request (optional, used for some API types to determine which secret to use)
 * @param {boolean} [strictSecretId=false] Forbid fallback to active global secret when `secretId` is empty
 */
export function setAdditionalHeadersByType(requestHeaders, type, server, directories, secretId = null, strictSecretId = false) {
    const getHeaders = type && Object.hasOwn(HEADER_GETTERS, type) ? HEADER_GETTERS[type] : null;
    const headers = getHeaders ? getHeaders(directories, secretId, Boolean(strictSecretId)) : {};

    if (typeof server === 'string' && server.length > 0) {
        try {
            const url = new URL(server);
            const overrideHeaders = getOverrideHeaders(url.host);

            if (overrideHeaders && Object.keys(overrideHeaders).length > 0) {
                Object.assign(headers, overrideHeaders);
            }
        } catch {
            // Do nothing
        }
    }

    Object.assign(requestHeaders, headers);
    addClientNameHeaders(requestHeaders);
}
