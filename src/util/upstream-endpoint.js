// SPDX-License-Identifier: AGPL-3.0-or-later

import { normalizeProviderBaseUrl } from './base-url.js';
import { trimTrailingSlash } from './primitives.js';

const LEGACY_OPENAI_SUFFIX_RE = /\/(chat\/completions|completions|models|embeddings|moderations|images\/generations)$/;
const VERSION_SEGMENT_RE = /\/v\d+(?:\/|$)/;

/**
 * Determine the endpoint configuration mode from a request body.
 *
 * @param {Record<string, any> | null | undefined} body Request body.
 * @returns {{ mode: 'reverse_proxy' | 'base_url' | 'official', rawUrl: string, hasCustomUrl: boolean }}
 */
export function resolveEndpointMode(body) {
    const reverseProxy = String(body?.reverse_proxy || '').trim();
    if (reverseProxy) {
        return { mode: 'reverse_proxy', rawUrl: reverseProxy, hasCustomUrl: true };
    }

    const baseUrl = String(body?.base_url || '').trim();
    if (baseUrl) {
        return { mode: 'base_url', rawUrl: baseUrl, hasCustomUrl: true };
    }

    return { mode: 'official', rawUrl: '', hasCustomUrl: false };
}

/**
 * Assert that a raw URL string parses as an `http:` or `https:` URL.
 *
 * @param {string} rawUrl Candidate URL string.
 * @param {string} [label] Human-readable URL label for error messages.
 * @returns {URL} Parsed URL instance.
 */
export function assertHttpUpstreamUrl(rawUrl, label = 'Upstream URL') {
    const raw = String(rawUrl ?? '').trim();
    let parsed;
    try {
        parsed = new URL(raw);
    } catch {
        throw new TypeError(`Invalid ${label}: ${raw}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new TypeError(`Invalid ${label} protocol: ${parsed.protocol}`);
    }
    return parsed;
}

/**
 * Check whether an error represents an invalid URL rejection.
 *
 * @param {unknown} error Caught error value.
 * @returns {boolean} True for `TypeError` or `ERR_INVALID_URL`.
 */
export function isInvalidUrlError(error) {
    return error instanceof TypeError
        || /** @type {{ name?: string }} */ (error)?.name === 'TypeError'
        || /** @type {{ code?: string }} */ (error)?.code === 'ERR_INVALID_URL';
}

/**
 * Normalize and validate a user-supplied reverse proxy URL.
 *
 * Only `openai` preserves legacy endpoint-suffix stripping and `/v1` completion.
 * All other sources keep their path prefix verbatim with trailing slashes stripped.
 *
 * @param {string} source Provider source identifier.
 * @param {string} reverseProxy Reverse proxy URL from the request body.
 * @returns {string} Validated reverse proxy URL.
 */
export function resolveReverseProxyUrl(source, reverseProxy) {
    const parsed = assertHttpUpstreamUrl(reverseProxy, 'reverse proxy URL');

    let path = parsed.pathname.replace(/\/+$/, '');
    if (source === 'openai') {
        path = path.replace(LEGACY_OPENAI_SUFFIX_RE, '').replace(/\/+$/, '');
        if (!VERSION_SEGMENT_RE.test(path)) {
            path = `${path}/v1`;
        }
    }

    parsed.pathname = path || '/';
    return trimTrailingSlash(parsed.toString());
}

/**
 * Resolve upstream endpoint URL and credential strictly by endpoint mode.
 *
 * Never calls `readSecret` in `reverse_proxy` mode and never reads
 * `body.proxy_password` in `base_url` or `official` mode.
 *
 * @param {object} options Resolution options.
 * @param {string} options.source Provider source identifier.
 * @param {Record<string, any> | null | undefined} options.body Request body.
 * @param {string} [options.defaultUrl] Official endpoint URL.
 * @param {() => string} [options.readSecret] Saved secret reader.
 * @returns {{ mode: 'reverse_proxy' | 'base_url' | 'official', url: string, rawUrl: string, apiKey: string, hasCustomUrl: boolean }}
 */
export function resolveUpstreamEndpoint({ source, body, defaultUrl = '', readSecret } = {}) {
    const { mode, rawUrl, hasCustomUrl } = resolveEndpointMode(body);

    if (mode === 'reverse_proxy') {
        return {
            mode,
            url: resolveReverseProxyUrl(source, rawUrl),
            rawUrl,
            apiKey: typeof body?.proxy_password === 'string' ? body.proxy_password : '',
            hasCustomUrl,
        };
    }

    const apiKey = String((typeof readSecret === 'function' ? readSecret() : '') || '');
    if (mode === 'base_url') {
        return {
            mode,
            url: normalizeProviderBaseUrl(source, rawUrl),
            rawUrl,
            apiKey,
            hasCustomUrl,
        };
    }

    return {
        mode,
        url: String(defaultUrl || ''),
        rawUrl,
        apiKey,
        hasCustomUrl,
    };
}

/**
 * Resolve Vertex AI base origin strictly by endpoint mode.
 *
 * @param {Record<string, any> | null | undefined} body Request body.
 * @param {string} region Vertex AI region.
 * @param {(region: string) => string} getVertexApiHost Official Vertex host resolver.
 * @returns {{ mode: 'reverse_proxy' | 'base_url' | 'official', origin: string, rawUrl: string, hasCustomUrl: boolean }}
 */
export function resolveVertexBaseUrl(body, region, getVertexApiHost) {
    const { mode, rawUrl, hasCustomUrl } = resolveEndpointMode(body);

    if (mode === 'reverse_proxy') {
        return {
            mode,
            origin: resolveReverseProxyUrl('vertexai', rawUrl),
            rawUrl,
            hasCustomUrl,
        };
    }

    if (mode === 'base_url') {
        return {
            mode,
            origin: normalizeProviderBaseUrl('vertexai', rawUrl),
            rawUrl,
            hasCustomUrl,
        };
    }

    return {
        mode,
        origin: getVertexApiHost(region),
        rawUrl,
        hasCustomUrl,
    };
}
