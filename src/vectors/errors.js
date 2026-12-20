// SPDX-License-Identifier: AGPL-3.0-or-later

import { createProxyBoundFetch, createRequestProxyAgent } from '../request-proxy.js';

/**
 * Resolves a fetch function bound to `request.body.network_proxy` when set.
 * Throws a 400 error if the supplied proxy URL is invalid or unsupported.
 *
 * @param {Function} baseFetch
 * @param {any} [request]
 * @returns {Function}
 */
export function resolveVectorFetch(baseFetch, request = null) {
    const rawProxy = request?.body?.network_proxy;
    if (rawProxy === undefined || rawProxy === null || String(rawProxy).trim() === '') {
        return baseFetch;
    }
    try {
        const agent = createRequestProxyAgent(rawProxy);
        return createProxyBoundFetch(baseFetch, agent);
    } catch (error) {
        throw Object.assign(new Error(error?.message || 'Invalid network proxy URL.'), {
            status: 400,
            code: 'invalid_proxy_url',
        });
    }
}

/**
 * Error thrown when an upstream vector or rerank HTTP service returns
 * malformed or non-JSON content (e.g. HTML error page from a proxy/CDN).
 */
export class UpstreamVectorError extends Error {
    /**
     * @param {object} options
     * @param {string} options.source Vector or rerank source identifier
     * @param {number} [options.upstreamStatus] HTTP status returned by upstream
     * @param {string} [options.message] Human-readable message
     * @param {unknown} [options.cause] Underlying parse error
     */
    constructor({ source, upstreamStatus, message, cause }) {
        super(
            message || `Upstream vector provider "${source}" returned invalid JSON${Number.isInteger(upstreamStatus) ? ` (HTTP ${upstreamStatus})` : ''}.`,
            cause !== undefined ? { cause } : undefined,
        );
        this.name = 'UpstreamVectorError';
        this.source = source;
        this.upstreamStatus = upstreamStatus;
        this.status = 502;
        this.code = 'upstream_invalid_json';
    }
}

/**
 * Parses an upstream HTTP response body as JSON, wrapping malformed JSON or
 * non-JSON bodies (such as HTML proxy error pages) into `UpstreamVectorError`
 * rather than letting a raw `SyntaxError` propagate.
 *
 * @param {any} response Fetch Response object
 * @param {string} source Provider/source name
 * @returns {Promise<any>}
 */
export async function parseVectorJsonResponse(response, source) {
    try {
        return await response.json();
    } catch (error) {
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
            throw error;
        }
        const upstreamStatus = typeof response?.status === 'number' ? response.status : undefined;
        throw new UpstreamVectorError({
            source,
            upstreamStatus,
            cause: error,
        });
    }
}
