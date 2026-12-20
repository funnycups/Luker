// SPDX-License-Identifier: AGPL-3.0-or-later
import net from 'node:net';
import rawFetch from 'node-fetch';
import { guardAbortedFetch } from '../util/node-fetch.js';

const fetch = guardAbortedFetch(rawFetch);
import { createGuardedHttpAgents, isProhibitedAddress, resolveAndValidatePublicHost } from '../net/outbound-guard.js';
import { createRequestProxyAgent, resolveProxyForUrl } from '../request-proxy.js';
import { redactError, sanitizeUrl } from '../util/redact.js';

// downstream-limit(transport): caps untrusted remote HTTP download buffer at 2 MiB before Node.js JSON.parse to protect V8 heap
export const MAX_PRESET_BYTES = 2 * 1024 * 1024;
// downstream-limit(protocol): bounds HTTP 3xx redirect hops per preset import against upstream redirect loops
export const MAX_REDIRECTS = 3;
// downstream-limit(hardware): bounds recursive JSON preset validation depth to prevent V8 JS call-stack overflow
export const MAX_JSON_DEPTH = 32;

const GITHUB_BLOB_HOSTS = new Set(['github.com', 'www.github.com']);
const GITHUB_BLOB_PATH_RE = /^\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const DNS_ERROR_CODES = new Set([
    'DNS_ERROR',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EAI_NONAME',
    'EAI_FAIL',
    'ESERVFAIL',
    'EREFUSED',
    'ENODATA',
    'ENOTIMP',
    'EFORMERR',
    'ETIMEOUT',
]);

const TLS_ERROR_CODES = new Set([
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'HOSTNAME_MISMATCH',
]);

export class PresetUrlImportError extends Error {
    /**
     * @param {number} status HTTP status code returned by the import endpoint.
     * @param {string} code Stable machine-readable error code.
     * @param {string} message Human-readable error message.
     * @param {number} [upstreamStatus] Optional upstream HTTP status code.
     */
    constructor(status, code, message, upstreamStatus) {
        super(message);
        this.name = 'PresetUrlImportError';
        this.status = status;
        this.code = code;
        if (upstreamStatus !== undefined) {
            this.upstreamStatus = upstreamStatus;
        }
    }
}

function normalizeHostname(hostname) {
    if (typeof hostname !== 'string') return '';
    return hostname.replace(/\.+$/, '').replace(/^\[|\]$/g, '');
}

function isProhibitedLocalHostname(hostname) {
    const lower = hostname.toLowerCase();
    return lower === 'localhost'
        || lower.endsWith('.localhost')
        || lower === 'ip6-localhost'
        || lower === 'ip6-loopback';
}

function assertValidRemoteParsedUrl(parsed) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new PresetUrlImportError(400, 'unsupported_protocol', 'Only HTTP and HTTPS URLs are supported.');
    }
    if (parsed.username !== '' || parsed.password !== '') {
        throw new PresetUrlImportError(400, 'url_credentials_forbidden', 'URLs containing embedded credentials are not allowed.');
    }
    if (parsed.port !== '') {
        throw new PresetUrlImportError(400, 'non_default_port', 'Explicit non-default ports are not allowed.');
    }
    const bareHost = normalizeHostname(parsed.hostname);
    if (!bareHost || /\s/.test(bareHost)) {
        throw new PresetUrlImportError(400, 'invalid_url', 'Preset URL hostname is invalid.');
    }
    if (isProhibitedLocalHostname(bareHost) || (net.isIP(bareHost) && isProhibitedAddress(bareHost))) {
        throw new PresetUrlImportError(400, 'ssrf_blocked', 'Outbound connection to a prohibited address is not permitted.');
    }
}

/**
 * Validate and normalize a remote preset URL, rewriting GitHub `blob` URLs
 * to `raw.githubusercontent.com` while preserving query params and stripping hashes.
 *
 * @param {string} rawUrl
 * @returns {{ sourceUrl: string, resolvedUrl: string, parsed: URL }}
 */
export function normalizeRemotePresetUrl(rawUrl) {
    if (rawUrl === undefined || rawUrl === null) {
        throw new PresetUrlImportError(400, 'missing_url', 'Preset URL is required.');
    }
    if (typeof rawUrl !== 'string') {
        throw new PresetUrlImportError(400, 'invalid_url', 'Preset URL must be a string.');
    }
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        throw new PresetUrlImportError(400, 'missing_url', 'Preset URL is required.');
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new PresetUrlImportError(400, 'invalid_url', 'Preset URL is not a valid URL.');
    }

    assertValidRemoteParsedUrl(parsed);

    const sourceUrl = parsed.toString();
    let resolvedParsed = new URL(sourceUrl);
    resolvedParsed.hash = '';

    if (GITHUB_BLOB_HOSTS.has(resolvedParsed.hostname)) {
        const match = GITHUB_BLOB_PATH_RE.exec(resolvedParsed.pathname);
        if (match) {
            const [, owner, repo, ref, filePath] = match;
            resolvedParsed = new URL(`https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}${resolvedParsed.search}`);
        }
    }

    return {
        sourceUrl,
        resolvedUrl: resolvedParsed.toString(),
        parsed: resolvedParsed,
    };
}

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * Validate a parsed remote preset JSON value against object shape, empty check,
 * nesting depth, and prototype-pollution key constraints.
 *
 * @param {unknown} value
 * @returns {object}
 */
export function validateImportedPresetObject(value) {
    if (!isPlainObject(value)) {
        throw new PresetUrlImportError(422, 'not_json_object', 'Remote preset must be a JSON object.');
    }
    if (Object.getOwnPropertyNames(value).length === 0) {
        throw new PresetUrlImportError(422, 'empty_preset', 'Remote preset object cannot be empty.');
    }

    const stack = [{ node: value, depth: 1 }];
    while (stack.length > 0) {
        const { node, depth } = stack.pop();
        if (depth > MAX_JSON_DEPTH) {
            throw new PresetUrlImportError(422, 'max_depth_exceeded', `Remote preset exceeds maximum nesting depth of ${MAX_JSON_DEPTH}.`);
        }

        if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) {
                const item = node[i];
                if (item !== null && typeof item === 'object') {
                    stack.push({ node: item, depth: depth + 1 });
                }
            }
            continue;
        }

        if (!isPlainObject(node)) {
            throw new PresetUrlImportError(422, 'not_json_object', 'Remote preset must be a plain JSON object.');
        }

        for (const key of Object.getOwnPropertyNames(node)) {
            if (FORBIDDEN_KEYS.has(key)) {
                throw new PresetUrlImportError(422, 'forbidden_key', `Remote preset contains forbidden property "${key}".`);
            }
            const child = node[key];
            if (child !== null && typeof child === 'object') {
                stack.push({ node: child, depth: depth + 1 });
            }
        }
    }

    return value;
}

function createAbortError(reason) {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    if (reason !== undefined) {
        err.cause = reason;
    }
    return err;
}

function isAbortError(error) {
    const seen = new Set();
    let cursor = error;
    while (cursor && typeof cursor === 'object' && !seen.has(cursor)) {
        seen.add(cursor);
        if (cursor.name === 'AbortError' || cursor.code === 'ABORT_ERR' || cursor.type === 'aborted') {
            return true;
        }
        cursor = cursor.cause;
    }
    return false;
}

function discardResponseBody(response) {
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

async function readStreamWithByteLimit(response, maxBytes, signal) {
    if (signal?.aborted) {
        discardResponseBody(response);
        throw createAbortError(signal.reason);
    }

    const rawContentLength = response.headers?.get?.('content-length');
    if (typeof rawContentLength === 'string') {
        const trimmedLength = rawContentLength.trim();
        if (/^\d+$/.test(trimmedLength)) {
            const declaredBytes = Number(trimmedLength);
            if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
                discardResponseBody(response);
                throw new PresetUrlImportError(413, 'response_too_large', `Remote preset exceeds the ${maxBytes}-byte size limit.`);
            }
        }
    }

    const body = response?.body;
    if (!body) {
        if (typeof response?.text === 'function') {
            const text = await response.text();
            if (Buffer.byteLength(text, 'utf8') > maxBytes) {
                throw new PresetUrlImportError(413, 'response_too_large', `Remote preset exceeds the ${maxBytes}-byte size limit.`);
            }
            return text;
        }
        return '';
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
                if (done) break;
                if (!value) continue;
                const buf = Buffer.isBuffer(value)
                    ? value
                    : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                totalBytes += buf.byteLength;
                if (totalBytes > maxBytes) {
                    await Promise.resolve(reader.cancel()).catch(() => {});
                    throw new PresetUrlImportError(413, 'response_too_large', `Remote preset exceeds the ${maxBytes}-byte size limit.`);
                }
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
                totalBytes += buf.byteLength;
                if (totalBytes > maxBytes) {
                    finishError(new PresetUrlImportError(413, 'response_too_large', `Remote preset exceeds the ${maxBytes}-byte size limit.`));
                    discardResponseBody(response);
                    return;
                }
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

    throw new Error('Unsupported response body stream.');
}

function derivePresetName(resolvedUrl) {
    try {
        const parsed = new URL(resolvedUrl);
        const segments = parsed.pathname.split('/').filter(Boolean);
        const last = segments.pop();
        if (!last) return 'Imported Preset';
        let decoded = last;
        try {
            decoded = decodeURIComponent(last);
        } catch {
            decoded = last;
        }
        const stem = decoded.replace(/\.json$/i, '').trim();
        if (!stem || stem === '.' || stem === '..') {
            return 'Imported Preset';
        }
        return stem;
    } catch {
        return 'Imported Preset';
    }
}

function collectErrorCodes(error) {
    const codes = [];
    const seen = new Set();
    let cursor = error;
    while (cursor && typeof cursor === 'object' && !seen.has(cursor)) {
        seen.add(cursor);
        if (typeof cursor.code === 'string' && cursor.code) {
            codes.push(cursor.code);
        }
        if (typeof cursor.errno === 'string' && cursor.errno && cursor.errno !== cursor.code) {
            codes.push(cursor.errno);
        }
        cursor = cursor.cause;
    }
    return codes;
}

function classifyTransportError(error, signal) {
    if (error instanceof PresetUrlImportError) {
        return error;
    }
    if (signal?.aborted || isAbortError(error)) {
        return isAbortError(error) ? error : createAbortError(signal?.reason);
    }

    const codes = collectErrorCodes(error);
    for (const rawCode of codes) {
        if (rawCode.toUpperCase() === 'PRIVATE_ADDRESS') {
            return new PresetUrlImportError(400, 'ssrf_blocked', 'Outbound connection to a prohibited address is not permitted.');
        }
    }
    for (const rawCode of codes) {
        if (DNS_ERROR_CODES.has(rawCode.toUpperCase())) {
            return new PresetUrlImportError(502, 'dns_error', 'Failed to resolve remote host.');
        }
    }
    for (const rawCode of codes) {
        const upper = rawCode.toUpperCase();
        if (
            upper.startsWith('ERR_TLS_')
            || upper.startsWith('ERR_SSL_')
            || upper.startsWith('ERR_CERT_')
            || upper.startsWith('CERT_')
            || TLS_ERROR_CODES.has(upper)
            || (upper === 'EPROTO' && /\b(tls|ssl)\b/i.test(String(error?.message || '')))
        ) {
            return new PresetUrlImportError(502, 'tls_error', 'TLS verification failed while connecting to remote host.');
        }
    }
    return new PresetUrlImportError(502, 'connection_failed', 'Failed to connect to remote host.');
}

/**
 * Fetch, validate, and parse a remote preset JSON document with SSRF guards,
 * bounded redirect following, streaming byte limit, and cancellation support.
 *
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {(hostname: string) => Promise<Array<{ address: string, family: 4 | 6 }>>} [options.resolveAll]
 * @param {(url: string) => string | Promise<string>} [options.resolveProxy]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {string | Buffer} [options.ca]
 * @returns {Promise<{ name: string, sourceUrl: string, resolvedUrl: string, preset: object }>}
 */
export async function fetchRemotePresetJson(rawUrl, {
    signal,
    resolveAll,
    resolveProxy = resolveProxyForUrl,
    fetchImpl = fetch,
    ca,
} = {}) {
    if (signal?.aborted) {
        throw createAbortError(signal.reason);
    }

    const initial = normalizeRemotePresetUrl(rawUrl);
    let current = initial;

    for (let redirects = 0; ; redirects++) {
        if (signal?.aborted) {
            throw createAbortError(signal.reason);
        }

        let proxyUrl = '';
        let agents = null;
        let abortListener = null;

        try {
            // Validate public DNS resolution unconditionally on every hop (direct and proxied)
            // before consulting or dispatching through any proxy transport.
            await resolveAndValidatePublicHost(current.parsed.hostname, {
                resolveAll,
                allowPrivate: false,
            });
            if (signal?.aborted) {
                throw createAbortError(signal.reason);
            }

            proxyUrl = String((await resolveProxy(current.resolvedUrl)) || '').trim();
            if (signal?.aborted) {
                throw createAbortError(signal.reason);
            }

            let agent;
            if (proxyUrl) {
                agent = createRequestProxyAgent(proxyUrl);
            } else {
                agents = createGuardedHttpAgents({
                    allowPrivate: false,
                    resolveAll,
                    resolveProxy: () => '',
                    ca,
                });
                agent = current.parsed.protocol === 'https:' ? agents.httpsAgent : agents.httpAgent;
                if (signal) {
                    abortListener = () => agents?.destroy();
                    signal.addEventListener('abort', abortListener, { once: true });
                    if (signal.aborted) {
                        throw createAbortError(signal.reason);
                    }
                }
            }

            const response = await fetchImpl(current.resolvedUrl, {
                method: 'GET',
                redirect: 'manual',
                signal,
                agent,
                headers: {
                    Accept: 'application/json, text/plain;q=0.9, */*;q=0.1',
                },
            });

            if (REDIRECT_STATUS_CODES.has(response.status)) {
                discardResponseBody(response);
                if (redirects >= MAX_REDIRECTS) {
                    throw new PresetUrlImportError(502, 'redirect_limit_exceeded', `Remote URL exceeded maximum of ${MAX_REDIRECTS} redirects.`);
                }
                const location = response.headers?.get?.('location');
                if (typeof location !== 'string' || !location.trim()) {
                    throw new PresetUrlImportError(502, 'invalid_redirect', 'Upstream redirect response is missing a Location header.');
                }
                let nextUrl;
                try {
                    nextUrl = new URL(location.trim(), current.resolvedUrl).toString();
                } catch {
                    throw new PresetUrlImportError(502, 'invalid_redirect', 'Upstream returned an invalid redirect location.');
                }
                current = normalizeRemotePresetUrl(nextUrl);
                continue;
            }

            if (!response.ok) {
                discardResponseBody(response);
                throw new PresetUrlImportError(
                    502,
                    'upstream_http_error',
                    `Remote server returned HTTP ${response.status}.`,
                    response.status,
                );
            }

            const rawText = await readStreamWithByteLimit(response, MAX_PRESET_BYTES, signal);
            let parsedJson;
            try {
                parsedJson = JSON.parse(rawText);
            } catch {
                throw new PresetUrlImportError(422, 'invalid_json', 'Remote response is not valid JSON.');
            }

            const preset = validateImportedPresetObject(parsedJson);
            return {
                name: derivePresetName(current.resolvedUrl),
                sourceUrl: initial.sourceUrl,
                resolvedUrl: current.resolvedUrl,
                preset,
            };
        } catch (error) {
            throw classifyTransportError(error, signal);
        } finally {
            if (abortListener && signal) {
                signal.removeEventListener('abort', abortListener);
            }
            agents?.destroy();
        }
    }
}

/**
 * Create the Express route handler for `POST /api/presets/import-url`.
 *
 * @param {object} [deps]
 * @param {(hostname: string) => Promise<Array<{ address: string, family: 4 | 6 }>>} [deps.resolveAll]
 * @param {(url: string) => string | Promise<string>} [deps.resolveProxy]
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {string | Buffer} [deps.ca]
 * @returns {import('express').RequestHandler}
 */
export function createImportUrlHandler(deps = {}) {
    return async function importUrlHandler(request, response) {
        const controller = new AbortController();
        const onClose = () => {
            if (!response.writableEnded) {
                controller.abort();
            }
        };
        response.on('close', onClose);

        try {
            const result = await fetchRemotePresetJson(request.body?.url, {
                signal: controller.signal,
                resolveAll: deps.resolveAll,
                resolveProxy: deps.resolveProxy,
                fetchImpl: deps.fetchImpl,
                ca: deps.ca,
            });
            if (controller.signal.aborted || response.writableEnded || response.destroyed) {
                return;
            }
            return response.status(200).json({
                ok: true,
                ...result,
            });
        } catch (error) {
            if (controller.signal.aborted || response.writableEnded || response.destroyed) {
                if (!response.writableEnded && !response.destroyed) {
                    response.status(499).end();
                }
                return;
            }
            if (error instanceof PresetUrlImportError) {
                return response.status(error.status).json({
                    ok: false,
                    code: error.code,
                    error: error.message,
                    ...(error.upstreamStatus !== undefined ? { status: error.upstreamStatus } : {}),
                });
            }
            const safeUrl = sanitizeUrl(request.body?.url);
            console.error('[Preset URL Import] Unexpected error importing', safeUrl, redactError(error));
            return response.status(502).json({
                ok: false,
                code: 'connection_failed',
                error: 'Failed to import preset from remote URL.',
            });
        } finally {
            response.off('close', onClose);
        }
    };
}
