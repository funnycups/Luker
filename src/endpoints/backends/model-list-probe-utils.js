// SPDX-License-Identifier: AGPL-3.0-or-later
import { Buffer } from 'node:buffer';
import { ProxyAgent, proxies } from 'proxy-agent';

import { getConfigValue } from '../../util.js';
import { isPrivateRequestFilterEnabled, resolvePrivateRequestFilterState } from '../../private-request-filter.js';
import { redactText } from '../../util/redact.js';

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
 * @param {unknown} error
 * @returns {boolean}
 */
export function isAbortError(error) {
    const seen = new Set();
    let cursor = error;
    while (cursor && typeof cursor === 'object' && !seen.has(cursor)) {
        seen.add(cursor);
        // @ts-ignore — inspect error shape across wrapped causes.
        if (cursor.name === 'AbortError' || cursor.code === 'ABORT_ERR' || cursor.type === 'aborted') {
            return true;
        }
        // @ts-ignore
        cursor = cursor.cause;
    }
    return false;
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
    const body = response?.body;
    if (!body) return;
    if (typeof body.cancel === 'function') {
        Promise.resolve(body.cancel()).catch(() => {});
        return;
    }
    if (typeof body.on === 'function') {
        body.on('error', () => {});
    }
    if (typeof body.pause === 'function') {
        body.pause();
    }
    if (typeof body.destroy === 'function') {
        body.destroy();
    }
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

function consumeBudgetBytes(budget, byteLength) {
    budget.remaining -= byteLength;
    return budget.remaining >= 0;
}

async function readResponseTextWithBudget(response, budget, signal) {
    if (signal?.aborted) {
        discardResponseBody(response);
        throw createAbortError(signal.reason);
    }

    const rawContentLength = response?.headers?.get?.('content-length');
    if (typeof rawContentLength === 'string') {
        const trimmedLength = rawContentLength.trim();
        if (/^\d+$/.test(trimmedLength)) {
            const declaredBytes = Number(trimmedLength);
            if (Number.isFinite(declaredBytes) && declaredBytes > budget.remaining) {
                discardResponseBody(response);
                throw new ProbeError(502, 'response_too_large', `Model list response exceeds the ${MAX_MODEL_LIST_BYTES}-byte size limit.`);
            }
        }
    }

    const body = response?.body;
    if (!body) {
        if (typeof response?.text === 'function') {
            const text = await response.text();
            if (!consumeBudgetBytes(budget, Buffer.byteLength(text, 'utf8'))) {
                throw new ProbeError(502, 'response_too_large', `Model list response exceeds the ${MAX_MODEL_LIST_BYTES}-byte size limit.`);
            }
            return text;
        }
        if (typeof response?.json === 'function') {
            const parsed = await response.json();
            const text = JSON.stringify(parsed) ?? '';
            if (!consumeBudgetBytes(budget, Buffer.byteLength(text, 'utf8'))) {
                throw new ProbeError(502, 'response_too_large', `Model list response exceeds the ${MAX_MODEL_LIST_BYTES}-byte size limit.`);
            }
            return text;
        }
        throw new ProbeError(502, 'invalid_json', 'Upstream model endpoint returned an empty response.');
    }

    if (typeof body.getReader === 'function') {
        const reader = body.getReader();
        const chunks = [];
        let totalBytes = 0;
        const onAbort = () => {
            Promise.resolve(reader.cancel()).catch(() => {});
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        try {
            while (true) {
                if (signal?.aborted) {
                    throw createAbortError(signal.reason);
                }
                const { done, value } = await reader.read();
                if (signal?.aborted) {
                    throw createAbortError(signal.reason);
                }
                if (done) break;
                if (!value) continue;
                const buf = Buffer.isBuffer(value)
                    ? value
                    : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                if (!consumeBudgetBytes(budget, buf.byteLength)) {
                    await Promise.resolve(reader.cancel()).catch(() => {});
                    throw new ProbeError(502, 'response_too_large', `Model list response exceeds the ${MAX_MODEL_LIST_BYTES}-byte size limit.`);
                }
                totalBytes += buf.byteLength;
                chunks.push(buf);
            }
            return Buffer.concat(chunks, totalBytes).toString('utf8');
        } finally {
            signal?.removeEventListener?.('abort', onAbort);
            try { reader.releaseLock(); } catch { /* ignore */ }
        }
    }

    if (typeof body.on === 'function') {
        return await new Promise((resolve, reject) => {
            const chunks = [];
            let totalBytes = 0;
            let settled = false;

            const cleanup = () => {
                body.off?.('data', onData);
                body.off?.('end', onEnd);
                body.off?.('error', onError);
                body.off?.('close', onClose);
                signal?.removeEventListener?.('abort', onAbort);
            };

            const finishError = (err) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(err);
            };

            const onData = (chunk) => {
                if (settled) return;
                const buf = Buffer.isBuffer(chunk)
                    ? chunk
                    : typeof chunk === 'string'
                        ? Buffer.from(chunk, 'utf8')
                        : Buffer.from(chunk);
                if (!consumeBudgetBytes(budget, buf.byteLength)) {
                    finishError(new ProbeError(502, 'response_too_large', `Model list response exceeds the ${MAX_MODEL_LIST_BYTES}-byte size limit.`));
                    discardResponseBody(response);
                    return;
                }
                totalBytes += buf.byteLength;
                chunks.push(buf);
            };

            const onEnd = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(Buffer.concat(chunks, totalBytes).toString('utf8'));
            };

            const onError = (err) => {
                if (signal?.aborted || isAbortError(err)) {
                    finishError(createAbortError(signal?.reason ?? err));
                    return;
                }
                finishError(err);
            };

            const onClose = () => {
                if (settled) return;
                if (signal?.aborted) {
                    finishError(createAbortError(signal.reason));
                    return;
                }
                if (!body.readableEnded) {
                    finishError(new Error('Upstream response stream closed prematurely.'));
                }
            };

            const onAbort = () => {
                finishError(createAbortError(signal?.reason));
                discardResponseBody(response);
            };

            body.on('data', onData);
            body.on('end', onEnd);
            body.on('error', onError);
            body.on('close', onClose);
            signal?.addEventListener?.('abort', onAbort, { once: true });
        });
    }

    throw new ProbeError(502, 'connection_failed', 'Unsupported response body stream.');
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
    if (status >= 300 && status < 400) {
        return new ProbeError(502, 'upstream_redirect', 'Upstream model endpoint attempted an HTTP redirect.', status);
    }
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
 * Checks redirect / HTTP error status before streaming JSON with the byte budget.
 *
 * @param {any} response
 * @param {{ remaining: number }} budget
 * @param {AbortSignal} [signal]
 * @returns {Promise<any>}
 */
export async function readProbeJsonResponse(response, budget, signal) {
    if (response.status >= 300 && response.status < 400) {
        discardResponseBody(response);
        throw mapUpstreamHttpStatusToProbeError(response.status, response.statusText);
    }
    if (!response.ok) {
        discardResponseBody(response);
        throw mapUpstreamHttpStatusToProbeError(response.status, response.statusText);
    }
    return readJsonWithByteLimit(response, budget, signal);
}

/**
 * Creates a transient non-pooled `ProxyAgent` fetch wrapper for one probe call.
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

    const privateFilterActive = isPrivateRequestFilterEnabled()
        || resolvePrivateRequestFilterState(getConfigValue('privateAddressWhitelist.mode', 'auto'), {
            listen: !!getConfigValue('listen', false, 'boolean'),
            userAccounts: !!getConfigValue('enableUserAccounts', false, 'boolean'),
        }).enabled;
    if (privateFilterActive) {
        throw new ProbeError(400, 'proxy_not_allowed', 'Per-request network proxy cannot be used while private address filtering is enabled.');
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new ProbeError(400, 'invalid_proxy_url', 'Invalid network proxy URL.');
    }

    const protocol = parsed.protocol.replace(/:$/, '');
    if (!Object.hasOwn(proxies, protocol)) {
        throw new ProbeError(400, 'invalid_proxy_url', 'Unsupported network proxy protocol.');
    }

    const agent = new ProxyAgent({
        getProxyForUrl: () => trimmed,
        keepAlive: false,
    });

    let cleanedUp = false;
    const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        try {
            agent.destroy();
        } catch {
            // Ignore errors on already-closed agents.
        }
    };

    return {
        fetchImpl: (url, options = {}) => baseFetch(url, { ...options, agent }),
        cleanup,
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
