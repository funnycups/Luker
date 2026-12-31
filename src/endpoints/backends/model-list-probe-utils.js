// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    ResponseBodyTooLargeError,
    destroyResponseBody,
    isAbortError,
    readResponseText,
} from '../../net/read-response-body.js';
import { createProxyBoundFetch, createRequestProxyAgent } from '../../request-proxy.js';
import { redactText } from '../../util/redact.js';

export { isAbortError };

// downstream-limit(transport): cap buffered model catalog response at 10 MiB to prevent Node.js V8 heap OOM on misconfigured or untrusted streams
export const MAX_MODEL_LIST_BYTES = 10 * 1024 * 1024;

export class ProbeError extends Error {
    /**
     * @param {number} status HTTP status code returned by the probe endpoint.
     * @param {string} code Stable machine-readable error code.
     * @param {string} message Human-readable error message.
     * @param {number} [upstreamStatus] Optional upstream HTTP status code.
     */
    constructor(status, code, message, upstreamStatus) {
        super(message);
        this.name = 'ProbeError';
        this.status = status;
        this.code = code;
        if (upstreamStatus !== undefined) {
            this.upstreamStatus = upstreamStatus;
        }
    }
}

/**
 * @param {unknown} reason
 * @returns {Error}
 */
export function createAbortError(reason) {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    // @ts-ignore — standard Node/Fetch error code property.
    err.code = 'ABORT_ERR';
    if (reason !== undefined) {
        err.cause = reason;
    }
    return err;
}

/**
 * Sleeps for `ms` milliseconds, rejecting immediately with an `AbortError` if
 * `signal` is already aborted or aborts during the wait.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function abortableDelay(ms, signal) {
    if (signal?.aborted) {
        return Promise.reject(createAbortError(signal.reason));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError(signal.reason));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener?.('abort', onAbort, { once: true });
    });
}

/**
 * @param {any} response
 */
export function discardResponseBody(response) {
    destroyResponseBody(response);
}

/**
 * Rejects any non-empty target URL that is invalid, non-HTTP(S), or carries
 * embedded userinfo credentials.
 *
 * @param {unknown} rawUrl
 */
export function assertNoUrlCredentials(rawUrl) {
    if (rawUrl === undefined || rawUrl === null) {
        return;
    }
    if (typeof rawUrl !== 'string') {
        throw new ProbeError(400, 'invalid_url', 'Target URL must be a string.');
    }
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return;
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new ProbeError(400, 'invalid_url', 'Target URL is not a valid URL.');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ProbeError(400, 'invalid_url', 'Only HTTP and HTTPS target URLs are supported.');
    }

    if (parsed.username !== '' || parsed.password !== '') {
        throw new ProbeError(400, 'url_credentials_forbidden', 'URLs containing embedded credentials are not allowed.');
    }
}

/**
 * Parses and validates draft model-probe authentication flags and URL fields.
 * Rejects `draft_no_auth: true` when not paired with `draft_probe: true` or when
 * combined with any explicit/saved credential field.
 *
 * @param {any} request Express request
 * @param {string[]} [urlFields] Body fields that must not embed URL credentials
 * @returns {{ isDraftProbe: boolean, draftApiKey: string, draftNoAuth: boolean }}
 */
export function parseDraftProbeAuth(request, urlFields = []) {
    const body = request?.body;
    const isDraftProbe = body?.draft_probe === true;
    const rawDraftNoAuth = body?.draft_no_auth;
    if (rawDraftNoAuth !== undefined && rawDraftNoAuth !== null && typeof rawDraftNoAuth !== 'boolean') {
        throw new ProbeError(400, 'invalid_request', 'draft_no_auth must be a boolean.');
    }
    const draftNoAuth = rawDraftNoAuth === true;
    if (draftNoAuth && !isDraftProbe) {
        throw new ProbeError(400, 'invalid_request', 'draft_no_auth requires draft_probe: true.');
    }

    const rawDraftKey = body?.draft_api_key;
    if (isDraftProbe && rawDraftKey !== undefined && rawDraftKey !== null && typeof rawDraftKey !== 'string') {
        throw new ProbeError(400, 'invalid_request', 'draft_api_key must be a string.');
    }
    const draftApiKey = isDraftProbe && typeof rawDraftKey === 'string' ? rawDraftKey.trim() : '';

    const rawSecretId = body?.secret_id ?? body?.secretId ?? '';
    const requestedSecretId = typeof rawSecretId === 'string'
        ? rawSecretId.trim()
        : (rawSecretId !== undefined && rawSecretId !== null && rawSecretId !== false ? String(rawSecretId).trim() : '');

    const hasProxyPassword = [body?.proxy_password, body?.proxyPassword].some((val) => {
        if (val === undefined || val === null || val === false) return false;
        return typeof val === 'string' ? val.trim().length > 0 : true;
    });

    if (isDraftProbe) {
        if (draftNoAuth && (draftApiKey || requestedSecretId || hasProxyPassword)) {
            throw new ProbeError(400, 'invalid_request', 'draft_no_auth cannot be used with draft_api_key, secret_id, or proxy_password.');
        }
        if (draftApiKey && requestedSecretId) {
            throw new ProbeError(400, 'invalid_request', 'draft_api_key and secret_id cannot be used together.');
        }
        for (const field of urlFields) {
            assertNoUrlCredentials(body?.[field]);
        }
    }

    return { isDraftProbe, draftApiKey, draftNoAuth };
}

async function readResponseTextWithBudget(response, budget, signal) {
    try {
        return await readResponseText(response, {
            maxBytes: MAX_MODEL_LIST_BYTES,
            budget,
            signal,
        });
    } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
            throw isAbortError(error) ? error : createAbortError(signal?.reason);
        }
        if (error instanceof ResponseBodyTooLargeError) {
            throw new ProbeError(
                502,
                'response_too_large',
                `Model list response exceeds the ${MAX_MODEL_LIST_BYTES}-byte size limit.`,
            );
        }
        if (error instanceof TypeError) {
            throw new ProbeError(502, 'connection_failed', 'Unsupported response body stream.');
        }
        throw error;
    }
}

/**
 * Streams and parses a JSON response while enforcing a cumulative byte budget.
 *
 * @param {any} response
 * @param {{ remaining: number }} [budget]
 * @param {AbortSignal} [signal]
 * @returns {Promise<any>}
 */
export async function readJsonWithByteLimit(response, budget = { remaining: MAX_MODEL_LIST_BYTES }, signal) {
    const activeBudget = budget && typeof budget.remaining === 'number'
        ? budget
        : { remaining: MAX_MODEL_LIST_BYTES };
    const rawText = await readResponseTextWithBudget(response, activeBudget, signal);
    try {
        return JSON.parse(rawText);
    } catch {
        throw new ProbeError(502, 'invalid_json', 'Upstream model endpoint did not return valid JSON.');
    }
}

/**
 * Maps an upstream HTTP status code into a structured `ProbeError`.
 *
 * @param {number} status
 * @param {string} [statusText]
 * @returns {ProbeError}
 */
export function mapUpstreamHttpStatusToProbeError(status, statusText = '') {
    const safeStatusText = redactText(String(statusText || '')).trim();
    if (status === 401 || status === 403) {
        return new ProbeError(502, 'auth_failed', 'Authentication failed at upstream model endpoint.', status);
    }
    if (status === 404) {
        return new ProbeError(502, 'endpoint_not_found', 'Upstream model list endpoint was not found.', status);
    }
    return new ProbeError(
        502,
        'upstream_http_error',
        `Upstream model endpoint returned HTTP ${status}${safeStatusText ? ` ${safeStatusText}` : ''}.`,
        status,
    );
}

/**
 * Checks HTTP error status before streaming JSON with the byte budget.
 *
 * @param {any} response
 * @param {{ remaining: number }} budget
 * @param {AbortSignal} [signal]
 * @returns {Promise<any>}
 */
export async function readProbeJsonResponse(response, budget, signal) {
    if (!response.ok) {
        discardResponseBody(response);
        throw mapUpstreamHttpStatusToProbeError(response.status, response.statusText);
    }
    return readJsonWithByteLimit(response, budget, signal);
}

/**
 * Binds a probe fetch implementation to a validated `request-proxy` agent
 * (supporting normalized HTTP, HTTPS, and SOCKS proxy URLs).
 * Validates the proxy URL without echoing the raw string in error messages.
 *
 * @param {Function} baseFetch
 * @param {unknown} rawProxyUrl
 * @returns {{ fetchImpl: Function, cleanup: () => void }}
 */
export function createTransientProbeProxyFetch(baseFetch, rawProxyUrl) {
    if (rawProxyUrl === undefined || rawProxyUrl === null || rawProxyUrl === '') {
        return { fetchImpl: baseFetch, cleanup: () => {} };
    }
    if (typeof rawProxyUrl !== 'string') {
        throw new ProbeError(400, 'invalid_proxy_url', 'Invalid network proxy URL.');
    }
    const trimmed = rawProxyUrl.trim();
    if (!trimmed) {
        return { fetchImpl: baseFetch, cleanup: () => {} };
    }

    let agent;
    try {
        agent = createRequestProxyAgent(trimmed);
    } catch (error) {
        const message = String(error?.message || '');
        if (message.startsWith('Unsupported proxy protocol:')) {
            throw new ProbeError(400, 'invalid_proxy_url', 'Unsupported network proxy protocol.');
        }
        throw new ProbeError(400, 'invalid_proxy_url', 'Invalid network proxy URL.');
    }

    return {
        fetchImpl: createProxyBoundFetch(/** @type {typeof fetch} */ (baseFetch), agent),
        cleanup: () => {},
    };
}

/**
 * Normalizes thrown errors from model probing into `ProbeError` or preserves aborts.
 *
 * @param {unknown} error
 * @param {AbortSignal} [signal]
 * @returns {Error}
 */
export function classifyProbeError(error, signal) {
    if (error instanceof ProbeError) {
        return error;
    }
    if (signal?.aborted || isAbortError(error)) {
        return isAbortError(error) ? /** @type {Error} */ (error) : createAbortError(signal?.reason);
    }
    // @ts-ignore
    if (error instanceof ResponseBodyTooLargeError || error?.cause instanceof ResponseBodyTooLargeError) {
        return new ProbeError(
            502,
            'response_too_large',
            `Model list response exceeds the ${MAX_MODEL_LIST_BYTES}-byte size limit.`,
        );
    }
    // @ts-ignore — inspect GoogleModelsHttpError / VertexModelsHttpError
    if ((error?.name === 'GoogleModelsHttpError' || error?.name === 'VertexModelsHttpError') && typeof error.status === 'number') {
        // @ts-ignore
        return mapUpstreamHttpStatusToProbeError(error.status, error.statusText);
    }
    // @ts-ignore
    if (error?.cause instanceof ProbeError) {
        // @ts-ignore
        return error.cause;
    }
    // @ts-ignore
    if (error?.name === 'GoogleModelsResponseError' || error?.name === 'VertexModelsResponseError') {
        // @ts-ignore
        const msg = String(error.message || '');
        if (msg.startsWith('Failed to fetch')) {
            return new ProbeError(502, 'connection_failed', 'Failed to connect to upstream model endpoint.');
        }
        return new ProbeError(502, 'invalid_json', redactText(msg) || 'Upstream model endpoint returned an invalid response.');
    }
    return new ProbeError(502, 'connection_failed', 'Failed to connect to upstream model endpoint.');
}
