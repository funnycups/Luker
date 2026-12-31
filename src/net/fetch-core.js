// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';
import { ReadableStream, TransformStream } from 'node:stream/web';
import types from 'node:util/types';
import zlib from 'node:zlib';

import { createFetchAbortError } from './abort.js';
import { dialOutbound } from './dialer.js';
import { sendH1Request } from './transport-h1.js';
import {
    DEFAULT_H2_PING_INTERVAL_MS,
    sendH2Request,
} from './transport-h2.js';

// downstream-limit(protocol): WHATWG Fetch Standard §4.4 mandates rejecting after 20 redirect hops
const MAX_REDIRECT_HOPS = 20;

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const CROSS_ORIGIN_SENSITIVE_HEADERS = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'x-api-key',
    'api-key',
    'apikey',
    'x-goog-api-key',
    'xi-api-key',
    'x-api-access-key',
]);

const BODY_SPECIFIC_HEADERS = new Set([
    'content-encoding',
    'content-language',
    'content-length',
    'content-location',
    'content-type',
    'transfer-encoding',
]);

function isRequestLike(input) {
    return Boolean(
        input
        && typeof input === 'object'
        && !(input instanceof URL)
        && typeof input.url === 'string'
        && ('method' in input || 'headers' in input),
    );
}

/**
 * Normalize headers from a `Headers` instance, tuple array, or plain object
 * into an array of `[name, value]` pairs, skipping `undefined` values on plain
 * objects so optional headers (`{ Authorization: token ? ... : undefined }`)
 * never serialize as `"undefined"`.
 *
 * @param {any} rawHeaders
 * @returns {Array<[string, string]>}
 */
function normalizeHeaderEntries(rawHeaders) {
    /** @type {Array<[string, string]>} */
    const entries = [];
    if (!rawHeaders) {
        return entries;
    }

    if (typeof rawHeaders[Symbol.iterator] === 'function' && !Array.isArray(rawHeaders)) {
        for (const pair of rawHeaders) {
            if (Array.isArray(pair) && pair.length >= 2 && pair[1] !== undefined) {
                entries.push([String(pair[0]), String(pair[1])]);
            }
        }
        return entries;
    }

    if (Array.isArray(rawHeaders)) {
        for (const pair of rawHeaders) {
            if (Array.isArray(pair) && pair.length >= 2 && pair[1] !== undefined) {
                entries.push([String(pair[0]), String(pair[1])]);
            }
        }
        return entries;
    }

    if (typeof rawHeaders.forEach === 'function') {
        rawHeaders.forEach((value, name) => {
            if (value !== undefined) {
                entries.push([String(name), String(value)]);
            }
        });
        return entries;
    }

    if (typeof rawHeaders === 'object') {
        for (const [name, value] of Object.entries(rawHeaders)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) {
                for (const item of value) {
                    if (item !== undefined) {
                        entries.push([name, String(item)]);
                    }
                }
            } else {
                entries.push([name, String(value)]);
            }
        }
    }

    return entries;
}

function hasHeaderCaseInsensitive(entries, targetLower) {
    return entries.some(([name]) => name.toLowerCase() === targetLower);
}

function removeHeadersCaseInsensitive(entries, lowerSet) {
    return entries.filter(([name]) => !lowerSet.has(name.toLowerCase()));
}

function setHeaderCaseInsensitive(entries, name, value) {
    const lower = name.toLowerCase();
    const filtered = entries.filter(([existing]) => existing.toLowerCase() !== lower);
    filtered.push([name, value]);
    return filtered;
}

/**
 * Prepare a request body into either a replayable `Uint8Array` buffer or a
 * single-use stream, returning inferred default headers (`content-type`,
 * `content-length`, or `.getHeaders()`).
 *
 * @param {any} rawBody
 * @returns {Promise<{
 *   source: Uint8Array | Readable | ReadableStream | null,
 *   replayable: boolean,
 *   byteLength: number | null,
 *   defaultContentType: string,
 *   extraHeaders: Array<[string, string]>,
 * }>}
 */
async function prepareRequestBody(rawBody) {
    if (rawBody === undefined || rawBody === null) {
        return {
            source: null,
            replayable: true,
            byteLength: null,
            defaultContentType: '',
            extraHeaders: [],
        };
    }

    if (typeof rawBody === 'string') {
        const bytes = Buffer.from(rawBody, 'utf8');
        return {
            source: bytes,
            replayable: true,
            byteLength: bytes.byteLength,
            defaultContentType: 'text/plain;charset=UTF-8',
            extraHeaders: [],
        };
    }

    if (Buffer.isBuffer(rawBody) || types.isUint8Array(rawBody)) {
        const bytes = Buffer.isBuffer(rawBody)
            ? rawBody
            : new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
        return {
            source: bytes,
            replayable: true,
            byteLength: bytes.byteLength,
            defaultContentType: '',
            extraHeaders: [],
        };
    }

    if (ArrayBuffer.isView(rawBody)) {
        const bytes = new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
        return {
            source: bytes,
            replayable: true,
            byteLength: bytes.byteLength,
            defaultContentType: '',
            extraHeaders: [],
        };
    }

    if (types.isAnyArrayBuffer(rawBody)) {
        const bytes = new Uint8Array(rawBody);
        return {
            source: bytes,
            replayable: true,
            byteLength: bytes.byteLength,
            defaultContentType: '',
            extraHeaders: [],
        };
    }

    if (rawBody instanceof URLSearchParams) {
        const bytes = Buffer.from(rawBody.toString(), 'utf8');
        return {
            source: bytes,
            replayable: true,
            byteLength: bytes.byteLength,
            defaultContentType: 'application/x-www-form-urlencoded;charset=UTF-8',
            extraHeaders: [],
        };
    }

    if (typeof FormData !== 'undefined' && rawBody instanceof FormData) {
        // Native Web FormData serialization via standard Response constructor
        // (zero WASM dependency; verified under `node --jitless` and Bun).
        const serialized = new Response(rawBody);
        const contentType = serialized.headers.get('content-type') || '';
        const bytes = new Uint8Array(await serialized.arrayBuffer());
        return {
            source: bytes,
            replayable: true,
            byteLength: bytes.byteLength,
            defaultContentType: contentType,
            extraHeaders: [],
        };
    }

    if (typeof Blob !== 'undefined' && rawBody instanceof Blob) {
        const bytes = new Uint8Array(await rawBody.arrayBuffer());
        return {
            source: bytes,
            replayable: true,
            byteLength: bytes.byteLength,
            defaultContentType: rawBody.type || '',
            extraHeaders: [],
        };
    }

    /** @type {Array<[string, string]>} */
    const extraHeaders = [];
    if (typeof rawBody.getHeaders === 'function') {
        const formHeaders = rawBody.getHeaders();
        if (formHeaders && typeof formHeaders === 'object') {
            for (const [k, v] of Object.entries(formHeaders)) {
                if (v !== undefined) {
                    extraHeaders.push([k, String(v)]);
                }
            }
        }
    }

    if (typeof rawBody.getReader === 'function' || typeof rawBody[Symbol.asyncIterator] === 'function' || rawBody instanceof Readable) {
        return {
            source: rawBody,
            replayable: false,
            byteLength: null,
            defaultContentType: '',
            extraHeaders,
        };
    }

    const fallbackBytes = Buffer.from(String(rawBody), 'utf8');
    return {
        source: fallbackBytes,
        replayable: true,
        byteLength: fallbackBytes.byteLength,
        defaultContentType: 'text/plain;charset=UTF-8',
        extraHeaders: [],
    };
}

function isZlibWrappedDeflate(b0, b1) {
    return (b0 & 0x0f) === 0x08 && (b0 >> 4) <= 7 && (((b0 << 8) | b1) % 31 === 0);
}

/**
 * Wrap a `ReadableStream<Uint8Array>` with a backpressure-driven Node `zlib`
 * decompression stream, supporting `gzip`, `x-gzip`, `br`, `zstd`, and both
 * RFC 1950 zlib-wrapped and RFC 1951 raw `deflate` payloads.
 *
 * @param {ReadableStream<Uint8Array>} sourceStream
 * @param {string} encodingToken
 * @returns {ReadableStream<Uint8Array>}
 */
function wrapDecompressionStage(sourceStream, encodingToken) {
    const token = encodingToken.trim().toLowerCase();
    if (!token || token === 'identity') {
        return sourceStream;
    }

    if (token === 'gzip' || token === 'x-gzip') {
        return pipeThroughLazyNodeZlib(sourceStream, () => zlib.createGunzip(), 0);
    }
    if (token === 'br') {
        return pipeThroughLazyNodeZlib(sourceStream, () => zlib.createBrotliDecompress(), 0);
    }
    if (token === 'deflate') {
        return pipeThroughLazyNodeZlib(
            sourceStream,
            (prefix) => (prefix.length >= 2 && isZlibWrappedDeflate(prefix[0], prefix[1])
                ? zlib.createInflate()
                : zlib.createInflateRaw()),
            2,
        );
    }
    if (token === 'zstd' && typeof zlib.createZstdDecompress === 'function') {
        return pipeThroughLazyNodeZlib(sourceStream, () => zlib.createZstdDecompress(), 0);
    }

    return sourceStream;
}

/**
 * Demand-driven (`pull()`) Web `ReadableStream` wrapper around a Node `zlib`
 * `Transform`. Never runs `zlib` in unconstrained flowing mode: stops reading
 * compressed chunks and pauses C++ decompression whenever `controller.desiredSize <= 0`
 * so unconsumed responses and high-ratio compressed payloads stay bounded in memory.
 *
 * @param {ReadableStream<Uint8Array>} sourceStream
 * @param {(prefix: Buffer) => import('node:stream').Transform} selectTransform
 * @param {number} minPrefixBytes
 * @returns {ReadableStream<Uint8Array>}
 */
function pipeThroughLazyNodeZlib(sourceStream, selectTransform, minPrefixBytes = 0) {
    /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
    let reader = null;
    /** @type {import('node:stream').Transform | null} */
    let transform = null;
    /** @type {Error | null} */
    let transformError = null;
    let pumping = false;
    let settled = false;
    let upstreamDone = false;
    let endSentToTransform = false;
    let writeInFlight = false;
    let prefix = Buffer.alloc(0);
    /** @type {(() => void) | null} */
    let progressWakeup = null;

    const notifyProgress = () => {
        const wake = progressWakeup;
        if (wake) {
            progressWakeup = null;
            wake();
        }
    };

    const waitForTransformProgress = () => new Promise((resolve) => {
        progressWakeup = resolve;
    });

    const ensureTransform = (samplePrefix) => {
        if (transform) return;
        transform = selectTransform(samplePrefix);
        transform.on('readable', notifyProgress);
        transform.on('end', notifyProgress);
        transform.on('error', (err) => {
            transformError = err;
            notifyProgress();
        });
    };

    const feedChunkToTransform = (buf) => {
        writeInFlight = true;
        transform.write(buf, (err) => {
            writeInFlight = false;
            if (err && !transformError) {
                transformError = err;
            }
            notifyProgress();
        });
    };

    const pump = async (controller) => {
        if (pumping || settled) return;
        pumping = true;
        try {
            while (!settled) {
                if (transformError) {
                    throw transformError;
                }

                if (transform) {
                    let drainedAll = true;
                    while ((controller.desiredSize ?? 1) > 0) {
                        const out = transform.read();
                        if (out === null) break;
                        const bytes = Buffer.isBuffer(out)
                            ? new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
                            : new Uint8Array(out);
                        controller.enqueue(bytes);
                    }
                    if ((controller.desiredSize ?? 1) <= 0) {
                        drainedAll = false;
                    }
                    if (transformError) {
                        throw transformError;
                    }
                    if (endSentToTransform && transform.readableEnded && transform.readableLength === 0) {
                        settled = true;
                        try { controller.close(); } catch { /* ignore */ }
                        break;
                    }
                    if (!drainedAll) {
                        break;
                    }
                    if (writeInFlight || (endSentToTransform && !transform.readableEnded)) {
                        await waitForTransformProgress();
                        continue;
                    }
                }

                if ((controller.desiredSize ?? 1) <= 0) {
                    break;
                }

                if (upstreamDone) {
                    if (!transform) {
                        if (prefix.length > 0) {
                            ensureTransform(prefix);
                            const remaining = prefix;
                            prefix = Buffer.alloc(0);
                            feedChunkToTransform(remaining);
                            continue;
                        }
                        settled = true;
                        try { controller.close(); } catch { /* ignore */ }
                        break;
                    }
                    if (!endSentToTransform) {
                        endSentToTransform = true;
                        transform.end();
                        if (transform.readableEnded && transform.readableLength === 0) {
                            settled = true;
                            try { controller.close(); } catch { /* ignore */ }
                            break;
                        }
                        await waitForTransformProgress();
                    }
                    continue;
                }

                const { done, value } = await reader.read();
                if (settled) break;
                if (done) {
                    upstreamDone = true;
                    continue;
                }
                if (!value || value.byteLength === 0) {
                    continue;
                }

                const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                if (!transform) {
                    if (minPrefixBytes > 0) {
                        prefix = prefix.length === 0 ? buf : Buffer.concat([prefix, buf]);
                        if (prefix.length < minPrefixBytes) {
                            continue;
                        }
                        ensureTransform(prefix);
                        const initial = prefix;
                        prefix = Buffer.alloc(0);
                        feedChunkToTransform(initial);
                        continue;
                    }
                    ensureTransform(Buffer.alloc(0));
                }

                feedChunkToTransform(buf);
            }
        } catch (err) {
            if (!settled) {
                settled = true;
                try { transform?.destroy(); } catch { /* ignore */ }
                try { await reader?.cancel(err); } catch { /* ignore */ }
                try { controller.error(err); } catch { /* ignore */ }
            }
        } finally {
            pumping = false;
            if (settled) {
                try { reader?.releaseLock(); } catch { /* ignore */ }
            }
        }
    };

    return new ReadableStream({
        start() {
            reader = sourceStream.getReader();
        },
        pull(controller) {
            return pump(controller);
        },
        async cancel(reason) {
            settled = true;
            notifyProgress();
            try { transform?.destroy(); } catch { /* ignore */ }
            try { await reader?.cancel(reason); } catch { /* ignore */ }
            try { reader?.releaseLock(); } catch { /* ignore */ }
        },
    });
}

/**
 * Enforce an optional response body byte limit (`init.size`).
 *
 * @param {ReadableStream<Uint8Array>} stream
 * @param {number} maxBytes
 * @param {string} urlHref
 * @returns {ReadableStream<Uint8Array>}
 */
function wrapMaxResponseBytes(stream, maxBytes, urlHref) {
    let seenBytes = 0;
    return stream.pipeThrough(new TransformStream({
        transform(chunk, controller) {
            seenBytes += chunk.byteLength;
            if (seenBytes > maxBytes) {
                const err = Object.assign(
                    new Error(`content size at ${urlHref} over limit: ${maxBytes}`),
                    { type: 'max-size', code: 'RESPONSE_BODY_TOO_LARGE' },
                );
                controller.error(err);
                return;
            }
            controller.enqueue(chunk);
        },
    }));
}

/**
 * Construct a standard Web `Response` annotated with `url` and `redirected`.
 *
 * @param {ReadableStream<Uint8Array> | null} body
 * @param {{ status: number, statusText: string, headers: Headers, url: string, redirected: boolean }} meta
 * @returns {Response}
 */
function buildStandardResponse(body, { status, statusText, headers, url, redirected, release }) {
    let response;
    try {
        response = new Response(body, {
            status,
            statusText,
            headers,
        });
    } catch (err) {
        if (body && typeof body.cancel === 'function') {
            Promise.resolve(body.cancel()).catch(() => {});
        }
        if (typeof release === 'function') {
            try { release(); } catch { /* ignore */ }
        }
        throw err;
    }
    Object.defineProperties(response, {
        url: { value: url, enumerable: true, configurable: true },
        redirected: { value: Boolean(redirected), enumerable: true, configurable: true },
    });
    return response;
}

/**
 * Luker's unified zero-WASM outbound HTTP/2 + HTTP/1.1 Fetch implementation.
 *
 * Features:
 *   - Native ALPN negotiation (`['h2', 'http/1.1']`) over direct, HTTP/HTTPS CONNECT,
 *     SOCKS4/4a/5/5h, and PAC proxy tunnels with zero retry fallbacks.
 *   - Active connection-level HTTP/2 `PING / PING ACK` keepalive while requests
 *     await upstream reasoning or streaming completion.
 *   - Unified SSRF private-address filtering (`trustPolicy: 'default' | 'untrusted'`)
 *     and legacy `agent` descriptor compatibility.
 *   - Standard Web `Response`, `Headers`, `FormData`, `Blob`, `ReadableStream`,
 *     and `AbortSignal` across Node, `--jitless` (iOS / HarmonyOS), Bun, and Deno.
 *
 * @param {string | URL | Request} input
 * @param {RequestInit & {
 *   agent?: any,
 *   proxy?: string,
 *   trustPolicy?: 'default' | 'untrusted',
 *   compress?: boolean,
 *   size?: number,
 *   ca?: string | Buffer | Array<string | Buffer>,
 *   rejectUnauthorized?: boolean,
 *   h2PingIntervalMs?: number,
 * }} [init]
 * @returns {Promise<Response>}
 */
export async function lukerFetch(input, init = {}) {
    const reqObj = isRequestLike(input) ? /** @type {Request} */ (input) : null;
    const signal = (init && typeof init === 'object' && 'signal' in init)
        ? init.signal
        : (reqObj?.signal ?? null);

    if (signal?.aborted) {
        throw createFetchAbortError(signal.reason);
    }

    const rawUrl = reqObj ? reqObj.url : input;
    let currentUrl;
    try {
        currentUrl = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(String(rawUrl));
    } catch (err) {
        throw new TypeError(`Invalid URL: ${String(rawUrl)}`, { cause: err });
    }

    if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
        throw new TypeError(`Unsupported URL protocol: ${currentUrl.protocol}`);
    }

    let method = String(init?.method ?? reqObj?.method ?? 'GET').toUpperCase();
    const redirectMode = String(init?.redirect ?? reqObj?.redirect ?? 'follow').toLowerCase();
    if (redirectMode !== 'follow' && redirectMode !== 'manual' && redirectMode !== 'error') {
        throw new TypeError(`Invalid redirect mode: ${redirectMode}`);
    }

    let rawBody;
    if (init?.body !== undefined) {
        rawBody = init.body;
    } else if (reqObj && method !== 'GET' && method !== 'HEAD' && reqObj.body !== null && reqObj.body !== undefined) {
        if (/** @type {any} */ (reqObj).duplex !== 'half' && !reqObj.bodyUsed && typeof reqObj.arrayBuffer === 'function') {
            rawBody = new Uint8Array(await reqObj.arrayBuffer());
        } else {
            rawBody = reqObj.body;
        }
    }

    if ((method === 'GET' || method === 'HEAD') && rawBody !== undefined && rawBody !== null) {
        throw new TypeError('Request with GET/HEAD method cannot have body.');
    }

    let headerEntries = reqObj ? normalizeHeaderEntries(reqObj.headers) : [];
    if (init?.headers) {
        // `init.headers` replaces `Request.headers` per Fetch specification.
        headerEntries = normalizeHeaderEntries(init.headers);
    } else if (reqObj && init?.body !== undefined) {
        // Overriding `Request.body` invalidates any inherited `Content-Length`.
        headerEntries = removeHeadersCaseInsensitive(headerEntries, new Set(['content-length']));
    }

    let preparedBody = await prepareRequestBody(rawBody);
    if (signal?.aborted) {
        throw createFetchAbortError(signal.reason);
    }

    for (const [extraName, extraValue] of preparedBody.extraHeaders) {
        if (!hasHeaderCaseInsensitive(headerEntries, extraName.toLowerCase())) {
            headerEntries.push([extraName, extraValue]);
        }
    }
    if (preparedBody.defaultContentType && !hasHeaderCaseInsensitive(headerEntries, 'content-type')) {
        headerEntries.push(['content-type', preparedBody.defaultContentType]);
    }
    if (
        preparedBody.byteLength !== null
        && preparedBody.source !== null
        && !hasHeaderCaseInsensitive(headerEntries, 'content-length')
        && !hasHeaderCaseInsensitive(headerEntries, 'transfer-encoding')
    ) {
        headerEntries.push(['content-length', String(preparedBody.byteLength)]);
    }

    const compress = init?.compress !== false;
    if (compress && !hasHeaderCaseInsensitive(headerEntries, 'accept-encoding')) {
        headerEntries.push(['accept-encoding', 'gzip, deflate, br']);
    }
    if (!hasHeaderCaseInsensitive(headerEntries, 'accept')) {
        headerEntries.push(['accept', '*/*']);
    }
    if (!hasHeaderCaseInsensitive(headerEntries, 'user-agent')) {
        headerEntries.push(['user-agent', 'luker-fetch/1.0']);
    }

    const maxSize = Number(init?.size);
    const hasSizeLimit = Number.isFinite(maxSize) && maxSize > 0;
    const pingIntervalMs = init?.h2PingIntervalMs !== undefined
        ? Number(init.h2PingIntervalMs)
        : DEFAULT_H2_PING_INTERVAL_MS;
    const rejectUnauthorized = init?.rejectUnauthorized !== false;
    const ca = init?.ca;

    for (let hop = 0; ; hop++) {
        if (signal?.aborted) {
            throw createFetchAbortError(signal.reason);
        }

        const dialed = await dialOutbound(currentUrl, {
            signal,
            proxyUrl: init?.proxy || '',
            trustPolicy: init?.trustPolicy || 'default',
            agent: init?.agent,
            ca,
            rejectUnauthorized,
        });

        let rawResponse;
        if (dialed.kind === 'socket' && dialed.protocol === 'h2') {
            rawResponse = await sendH2Request({
                tlsSocket: /** @type {import('node:tls').TLSSocket} */ (dialed.socket),
                url: currentUrl,
                method,
                headers: headerEntries,
                body: preparedBody.source,
                signal,
                pingIntervalMs,
            });
        } else if (dialed.kind === 'http-forward-proxy') {
            rawResponse = await sendH1Request({
                url: currentUrl,
                method,
                headers: headerEntries,
                body: preparedBody.source,
                signal,
                forwardProxyUrl: dialed.proxyUrl,
                ca,
                rejectUnauthorized,
            });
        } else if (dialed.kind === 'custom-agent') {
            rawResponse = await sendH1Request({
                url: currentUrl,
                method,
                headers: headerEntries,
                body: preparedBody.source,
                signal,
                customAgent: dialed.agent,
                ca,
                rejectUnauthorized,
            });
        } else {
            rawResponse = await sendH1Request({
                url: currentUrl,
                method,
                headers: headerEntries,
                body: preparedBody.source,
                signal,
                preDialedSocket: dialed.socket,
                ca,
                rejectUnauthorized,
            });
        }

        const location = rawResponse.headers.get('location');
        const isRedirect = REDIRECT_STATUS_CODES.has(rawResponse.status) && typeof location === 'string' && location.length > 0;

        if (isRedirect) {
            if (redirectMode === 'error') {
                if (rawResponse.body) {
                    try { await rawResponse.body.cancel(); } catch { /* ignore */ }
                }
                throw Object.assign(
                    new TypeError(`uri requested responds with a redirect, redirect mode is set to error: ${currentUrl.href}`),
                    { type: 'no-redirect', code: 'ERR_REDIRECT_DISALLOWED' },
                );
            }

            if (redirectMode === 'follow') {
                if (rawResponse.body) {
                    try { await rawResponse.body.cancel(); } catch { /* ignore */ }
                }
                if (hop >= MAX_REDIRECT_HOPS) {
                    throw Object.assign(
                        new TypeError(`maximum redirect reached at: ${currentUrl.href}`),
                        { type: 'max-redirect' },
                    );
                }

                let nextUrl;
                try {
                    nextUrl = new URL(location, currentUrl);
                } catch (err) {
                    throw new TypeError(`Invalid redirect Location "${location}" from ${currentUrl.href}`, { cause: err });
                }
                if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
                    throw new TypeError(`Unsupported redirect protocol: ${nextUrl.protocol}`);
                }

                const rewriteToGet = (rawResponse.status === 303 && method !== 'GET' && method !== 'HEAD')
                    || ((rawResponse.status === 301 || rawResponse.status === 302) && method === 'POST');

                if (rewriteToGet) {
                    method = 'GET';
                    preparedBody = {
                        source: null,
                        replayable: true,
                        byteLength: null,
                        defaultContentType: '',
                        extraHeaders: [],
                    };
                    headerEntries = removeHeadersCaseInsensitive(headerEntries, BODY_SPECIFIC_HEADERS);
                } else if (preparedBody.source !== null && !preparedBody.replayable) {
                    throw new TypeError(`Cannot follow HTTP ${rawResponse.status} redirect with a non-replayable streaming request body.`);
                }

                if (nextUrl.origin !== currentUrl.origin) {
                    headerEntries = removeHeadersCaseInsensitive(headerEntries, CROSS_ORIGIN_SENSITIVE_HEADERS);
                }
                // Strip any explicit Host override across redirect hops so the next hop gets its own authority.
                headerEntries = removeHeadersCaseInsensitive(headerEntries, new Set(['host']));
                currentUrl = nextUrl;
                continue;
            }
        }

        let finalBody = rawResponse.body;
        const responseHeaders = new Headers(rawResponse.headers);

        if (compress && finalBody !== null && (redirectMode !== 'manual' || !isRedirect)) {
            const rawEncoding = responseHeaders.get('content-encoding');
            if (rawEncoding) {
                const stages = rawEncoding
                    .split(',')
                    .map(s => s.trim().toLowerCase())
                    .filter(Boolean)
                    .reverse();
                const supportedStages = stages.every(s => (
                    s === 'identity'
                    || s === 'gzip'
                    || s === 'x-gzip'
                    || s === 'deflate'
                    || s === 'br'
                    || (s === 'zstd' && typeof zlib.createZstdDecompress === 'function')
                ));
                if (supportedStages && stages.some(s => s !== 'identity')) {
                    for (const stage of stages) {
                        finalBody = wrapDecompressionStage(finalBody, stage);
                    }
                    responseHeaders.delete('content-encoding');
                    responseHeaders.delete('content-length');
                }
            }
        }

        if (hasSizeLimit && finalBody !== null) {
            const declaredLen = Number(responseHeaders.get('content-length') || '');
            if (Number.isFinite(declaredLen) && declaredLen > maxSize) {
                try { await finalBody.cancel(); } catch { /* ignore */ }
                throw Object.assign(
                    new Error(`content size at ${currentUrl.href} over limit: ${maxSize}`),
                    { type: 'max-size', code: 'RESPONSE_BODY_TOO_LARGE' },
                );
            }
            finalBody = wrapMaxResponseBytes(finalBody, maxSize, currentUrl.href);
        }

        return buildStandardResponse(finalBody, {
            status: rawResponse.status,
            statusText: rawResponse.statusText,
            headers: responseHeaders,
            url: currentUrl.href,
            redirected: hop > 0,
            release: rawResponse.release,
        });
    }
}

const { Headers, Request, Response, FormData, Blob } = globalThis;

export { setHeaderCaseInsensitive, Headers, Request, Response, FormData, Blob };
export default lukerFetch;
