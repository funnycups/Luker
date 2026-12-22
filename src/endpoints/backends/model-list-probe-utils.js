// SPDX-License-Identifier: AGPL-3.0-or-later
import { Buffer } from 'node:buffer';
import { ProxyAgent, proxies } from 'proxy-agent';

import { getConfigValue } from '../../util.js';
import { isPrivateRequestFilterEnabled, resolvePrivateRequestFilterState } from '../../private-request-filter.js';
import { redactError, redactText } from '../../util/redact.js';

// downstream-limit(transport): cap buffered model catalog response at 10 MiB to prevent Node.js V8 heap OOM on misconfigured or untrusted streams
export const MAX_MODEL_LIST_BYTES = 10 * 1024 * 1024;

const ENDPOINT_SUFFIXES = [
    '/chat/completions',
    '/completions',
    '/messages',
    '/responses',
    '/chat',
    '/api/embeddings/compute',
    '/embedding/text',
    '/embeddings',
    '/api/embed',
    '/embed',
    '/rerank',
    '/models',
];

const PROFILE_URL_FIELDS = [
    'api-url',
    'base-url',
    'proxy-url',
    'reverse-proxy',
    'custom-url',
    'responses-url',
    'azure-base-url',
    'server-url',
    'api-server',
    'apiUrl',
    'baseUrl',
    'proxyUrl',
    'reverseProxy',
    'customUrl',
    'responsesUrl',
    'azureBaseUrl',
    'serverUrl',
    'apiServer',
    'api_url',
    'base_url',
    'proxy_url',
    'reverse_proxy',
    'custom_url',
    'responses_url',
    'azure_base_url',
    'server_url',
    'api_server',
];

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

/**
 * Returns the normalized base URL as an alternate guard target whenever
 * non-version-stripping normalization changed the caller's entered URL.
 *
 * @param {string} customUrl
 * @param {string} normalizedUrl
 * @returns {string}
 */
export function resolveAlternateTargetUrl(customUrl, normalizedUrl) {
    return customUrl && normalizedUrl && normalizedUrl !== customUrl ? normalizedUrl : '';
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

function stripKnownEndpointSuffix(pathname) {
    for (const suffix of ENDPOINT_SUFFIXES) {
        if (pathname.endsWith(suffix)) {
            return pathname.slice(0, -suffix.length).replace(/\/+$/, '');
        }
    }
    return pathname;
}

function normalizeUrlParts(rawUrl) {
    if (typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const strippedPath = stripKnownEndpointSuffix(cleanPath);
    return {
        origin: parsed.origin,
        path: cleanPath,
        strippedPath,
    };
}

function isUrlPrefixMatch(targetPath, basePath) {
    if (basePath === '') return true;
    return targetPath === basePath || targetPath.startsWith(`${basePath}/`);
}

function isNormalizedUrlMatch(target, candidate) {
    if (!target || !candidate) return false;
    if (target.origin !== candidate.origin) return false;
    if (candidate.path === '') {
        return true;
    }
    if (candidate.strippedPath === '') {
        return target.path === candidate.path || target.strippedPath === '';
    }
    return isUrlPrefixMatch(target.path, candidate.path)
        || isUrlPrefixMatch(target.strippedPath, candidate.strippedPath);
}

function isKeylessSavedChatProfile(profile) {
    if (String(profile?.mode || '').trim() !== 'cc') {
        return false;
    }
    if (String(profile?.['secret-id'] || profile?.secret_id || '').trim()) {
        return false;
    }
    if (String(profile?.['proxy-url'] || '').trim() || String(profile?.['proxy-password'] || '').trim()) {
        return false;
    }
    if (String(profile?.['custom-connection']?.credential?.id || '').trim()) {
        return false;
    }
    return true;
}

function collectSavedProfileUrls(settings) {
    const urls = [];
    const pushUrl = (raw) => {
        const normalized = normalizeUrlParts(raw);
        if (normalized) {
            urls.push(normalized);
        }
    };

    const containers = [
        settings?.extension_settings?.connectionManager?.profiles,
        settings?.extension_settings?.embeddingProfiles,
        settings?.extension_settings?.rerankProfiles,
        settings?.embeddingProfiles,
        settings?.rerankProfiles,
    ];

    for (const list of containers) {
        if (!Array.isArray(list)) continue;
        for (const profile of list) {
            if (!profile || typeof profile !== 'object') continue;
            if (profile['strict-secret-id'] === true || profile['strict-secret-id'] === 'true' || isKeylessSavedChatProfile(profile)) {
                continue;
            }
            for (const field of PROFILE_URL_FIELDS) {
                pushUrl(profile[field]);
            }
        }
    }

    const proxyLists = [
        settings?.oai_settings?.proxies,
        settings?.proxies,
    ];
    for (const list of proxyLists) {
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
            if (!entry || typeof entry !== 'object') continue;
            pushUrl(entry.url);
        }
    }

    const oaiSettings = settings?.oai_settings;
    if (oaiSettings && typeof oaiSettings === 'object') {
        for (const field of PROFILE_URL_FIELDS) {
            pushUrl(oaiSettings[field]);
        }
        const baseUrlsBySource = oaiSettings.base_urls_by_source;
        if (baseUrlsBySource && typeof baseUrlsBySource === 'object' && !Array.isArray(baseUrlsBySource)) {
            for (const rawUrl of Object.values(baseUrlsBySource)) {
                pushUrl(rawUrl);
            }
        }
    }

    const vectorSettings = settings?.extension_settings?.vectors;
    if (vectorSettings && typeof vectorSettings === 'object' && !Array.isArray(vectorSettings)) {
        for (const value of Object.values(vectorSettings)) {
            if (typeof value === 'string') {
                pushUrl(value);
            } else if (value && typeof value === 'object' && !Array.isArray(value)) {
                for (const nested of Object.values(value)) {
                    pushUrl(nested);
                }
            }
        }
    }

    const sdSettings = settings?.extension_settings?.sd;
    if (sdSettings && typeof sdSettings === 'object' && !Array.isArray(sdSettings)) {
        for (const [key, value] of Object.entries(sdSettings)) {
            if (/^horde/i.test(key)) continue;
            pushUrl(value);
        }
    }

    const captionSettings = settings?.extension_settings?.caption;
    if (captionSettings && typeof captionSettings === 'object') {
        pushUrl(captionSettings.alt_endpoint_url);
    }

    const ttsSettings = settings?.extension_settings?.tts;
    if (ttsSettings && typeof ttsSettings === 'object') {
        for (const providerSettings of Object.values(ttsSettings)) {
            if (!providerSettings || typeof providerSettings !== 'object') continue;
            pushUrl(providerSettings.provider_endpoint);
            pushUrl(providerSettings.apiHost);
            pushUrl(providerSettings.endpoint);
            pushUrl(providerSettings.apiUrl);
        }
    }

    const textgenSettings = settings?.textgenerationwebui_settings;
    if (textgenSettings && typeof textgenSettings === 'object') {
        pushUrl(textgenSettings.server_url);
        const serverUrls = textgenSettings.server_urls;
        if (serverUrls && typeof serverUrls === 'object') {
            for (const rawUrl of Object.values(serverUrls)) {
                pushUrl(rawUrl);
            }
        }
    }
    pushUrl(settings?.api_server_textgenerationwebui);

    const kaiSettings = settings?.kai_settings;
    if (kaiSettings && typeof kaiSettings === 'object') {
        pushUrl(kaiSettings.api_server);
    }
    pushUrl(settings?.api_server);

    return urls;
}

/**
 * Guards saved secrets against exfiltration to arbitrary custom URLs when
 * `allowKeysExposure` is disabled.
 *
 * @param {any} request Express request
 * @param {object} options
 * @param {string} options.targetUrl Effective target URL receiving credentials
 * @param {string} [options.alternateTargetUrl] Optional normalized target URL (only checked when adding a provider base path)
 * @param {string | string[]} [options.officialOrigin] Official provider origin(s)
 * @param {'cc'|'embed'|'rerank'|'tts'|'media'} [options.mode='cc'] Probe mode
 * @returns {Promise<void>}
 */
export async function assertSavedSecretAllowedForUrl(request, { targetUrl, alternateTargetUrl, officialOrigin, mode = 'cc' } = {}) {
    assertNoUrlCredentials(targetUrl);
    if (alternateTargetUrl) {
        assertNoUrlCredentials(alternateTargetUrl);
    }

    if (getConfigValue('allowKeysExposure', false, 'boolean') === true) {
        return;
    }

    const normalizedTarget = normalizeUrlParts(targetUrl);
    if (!normalizedTarget) {
        throw new ProbeError(400, 'invalid_url', 'Target URL is not a valid URL.');
    }
    const normalizedTargets = [normalizedTarget];
    if (alternateTargetUrl) {
        const normalizedAlternate = normalizeUrlParts(alternateTargetUrl);
        if (normalizedAlternate) {
            normalizedTargets.push(normalizedAlternate);
        }
    }

    const officialOrigins = Array.isArray(officialOrigin) ? officialOrigin : [officialOrigin];
    for (const candidate of officialOrigins) {
        const normalizedOfficial = normalizeUrlParts(candidate);
        if (normalizedOfficial && normalizedTargets.some(target => isNormalizedUrlMatch(target, normalizedOfficial))) {
            return;
        }
    }

    const handle = String(request?.user?.profile?.handle || request?.user?.handle || '').trim();
    if (!handle) {
        throw new ProbeError(500, 'settings_read_failed', 'Unable to identify user handle for settings verification.');
    }

    let settings;
    try {
        // Lazy-load storage registry so pure/mocked unit test graphs for model-list
        // do not pull in storage engine transitive imports eagerly.
        const { getSettingsRepo } = await import('../../storage/index.js');
        settings = await getSettingsRepo().get(handle);
    } catch (error) {
        console.error('Failed to read user settings during model probe guard:', redactError(error));
        throw new ProbeError(500, 'settings_read_failed', 'Failed to read user settings for secret authorization.');
    }

    if (settings !== null && settings !== undefined && typeof settings !== 'object') {
        throw new ProbeError(500, 'settings_read_failed', 'User settings document is invalid.');
    }

    const savedUrls = collectSavedProfileUrls(settings || {});
    if (savedUrls.some(saved => normalizedTargets.some(target => isNormalizedUrlMatch(target, saved)))) {
        return;
    }

    throw new ProbeError(
        403,
        'secret_url_mismatch',
        `Saved ${mode} secret cannot be sent to an unsaved custom URL while allowKeysExposure is disabled.`,
    );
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
