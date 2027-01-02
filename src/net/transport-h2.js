// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import http from 'node:http';
import http2 from 'node:http2';
import { ByteLengthQueuingStrategy, ReadableStream } from 'node:stream/web';
import types from 'node:util/types';
import { createFetchAbortError } from './abort.js';

function normalizeTransportError(err, fallbackMessage) {
    if ((typeof Error.isError === 'function' && Error.isError(err)) || types.isNativeError(err)) {
        return /** @type {Error} */ (err);
    }
    if (err && typeof err === 'object' && typeof err.message === 'string') {
        return /** @type {Error} */ (err);
    }
    return new Error(String(err || fallbackMessage));
}

const {
    NGHTTP2_CANCEL,
    NGHTTP2_FLAG_END_STREAM,
    NGHTTP2_NO_ERROR,
} = http2.constants;

// RFC 9113 §8.2.2 connection-specific headers prohibited in HTTP/2 frames.
const FORBIDDEN_H2_REQUEST_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-connection',
    'transfer-encoding',
    'upgrade',
    'http2-settings',
    'host',
]);

// Connection-level HTTP/2 PING cadence while an active request stream awaits
// upstream headers or body frames. Keeps NAT/proxy tunnels alive during silent
// non-streaming reasoning turns without imposing any wall-clock timeout on
// long-running model generations.
export const DEFAULT_H2_PING_INTERVAL_MS = 20_000;

// RFC 9113 §6.5.2 / §6.9.2 default both HTTP/2 stream and connection receive
// windows to 65,535 bytes (64 KiB), which caps high-RTT downloads to
// 64 KiB / RTT because `node:http2` does not auto-tune flow-control windows.
// Start with a 1 MiB window so typical API payloads finish in one round trip
// while bounding unconsumed buffering, then expand both windows to 16 MiB once
// the consumer actively drains a larger response body.
export const DEFAULT_H2_INITIAL_WINDOW_BYTES = 1024 * 1024;
export const DEFAULT_H2_STREAMING_WINDOW_BYTES = 16 * 1024 * 1024;
const H2_WINDOW_EXPAND_THRESHOLD_BYTES = 64 * 1024;
const H2_MAX_SESSION_MEMORY_MB = 64;

// Demand-driven Web ReadableStream backpressure ceiling (256 KiB unread bytes).
// `ByteLengthQueuingStrategy({ highWaterMark: 0 })` prevents eager pulling
// before the caller touches `response.body`, while pausing only when queued
// unread bytes reach 256 KiB eliminates per-chunk pause/resume and PING timer
// churn during active downloads.
const STREAM_BACKPRESSURE_HIGH_WATER_MARK_BYTES = 256 * 1024;

/**
 * Build an outgoing HTTP/2 header block from normalized `[name, value]` pairs.
 *
 * @param {URL} url
 * @param {string} method
 * @param {Array<[string, string]>} headerEntries
 * @returns {import('node:http2').OutgoingHttpHeaders}
 */
function buildH2OutgoingHeaders(url, method, headerEntries) {
    let explicitHost = '';
    /** @type {Record<string, string | string[]>} */
    const regularHeaders = Object.create(null);

    for (const [rawName, rawValue] of headerEntries) {
        const lower = String(rawName || '').trim().toLowerCase();
        if (!lower || lower.startsWith(':')) {
            continue;
        }
        const value = String(rawValue ?? '');
        if (lower === 'host') {
            explicitHost = value;
            continue;
        }
        if (FORBIDDEN_H2_REQUEST_HEADERS.has(lower)) {
            continue;
        }
        if (lower === 'te') {
            if (value.trim().toLowerCase() === 'trailers') {
                regularHeaders.te = 'trailers';
            }
            continue;
        }
        const existing = regularHeaders[lower];
        if (existing === undefined) {
            regularHeaders[lower] = value;
        } else if (Array.isArray(existing)) {
            existing.push(value);
        } else {
            regularHeaders[lower] = [existing, value];
        }
    }

    return {
        ':method': method,
        ':path': `${url.pathname || '/'}${url.search || ''}`,
        ':scheme': 'https',
        ':authority': explicitHost || url.host,
        ...regularHeaders,
    };
}

/**
 * Convert incoming `node:http2` response headers into a standard Web `Headers`
 * instance and numeric status code.
 *
 * @param {import('node:http2').IncomingHttpHeaders & import('node:http2').IncomingHttpStatusHeader} rawHeaders
 * @returns {{ status: number, statusText: string, headers: Headers }}
 */
function parseH2IncomingHeaders(rawHeaders) {
    const status = Number(rawHeaders[':status'] ?? 200);
    const statusText = http.STATUS_CODES[status] || '';
    const headers = new Headers();

    for (const [name, value] of Object.entries(rawHeaders)) {
        if (!name || name.startsWith(':') || value === undefined) {
            continue;
        }
        if (Array.isArray(value)) {
            for (const item of value) {
                if (item !== undefined) {
                    headers.append(name, String(item));
                }
            }
        } else {
            headers.append(name, String(value));
        }
    }

    return { status, statusText, headers };
}

/**
 * Stream a prepared request body into an HTTP/2 client stream with backpressure.
 *
 * @param {import('node:http2').ClientHttp2Stream} h2Stream
 * @param {Uint8Array | import('node:stream').Readable | ReadableStream | null} bodySource
 * @param {() => boolean} isTerminated
 * @returns {Promise<void>}
 */
async function writeH2RequestBody(h2Stream, bodySource, isTerminated, signal) {
    if (bodySource === null || bodySource === undefined) {
        if (!isTerminated() && !h2Stream.destroyed && !h2Stream.writableEnded) {
            h2Stream.end();
        }
        return;
    }

    if (types.isUint8Array(bodySource) || Buffer.isBuffer(bodySource)) {
        if (isTerminated() || h2Stream.destroyed) {
            return;
        }
        const buf = Buffer.isBuffer(bodySource)
            ? bodySource
            : Buffer.from(bodySource.buffer, bodySource.byteOffset, bodySource.byteLength);
        if (buf.byteLength === 0) {
            h2Stream.end();
            return;
        }
        h2Stream.end(buf);
        return;
    }

    const writeChunk = (chunk) => new Promise((resolve, reject) => {
        if (isTerminated() || h2Stream.destroyed) {
            resolve();
            return;
        }
        const buf = Buffer.isBuffer(chunk)
            ? chunk
            : (types.isUint8Array(chunk)
                ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                : Buffer.from(chunk));
        if (buf.byteLength === 0) {
            resolve();
            return;
        }
        const onError = (err) => {
            cleanup();
            reject(err);
        };
        const onClose = () => {
            cleanup();
            resolve();
        };
        const onDrain = () => {
            cleanup();
            resolve();
        };
        const cleanup = () => {
            h2Stream.off('error', onError);
            h2Stream.off('close', onClose);
            h2Stream.off('drain', onDrain);
        };
        h2Stream.once('error', onError);
        h2Stream.once('close', onClose);
        const canContinue = h2Stream.write(buf);
        if (canContinue) {
            cleanup();
            resolve();
        } else {
            h2Stream.once('drain', onDrain);
        }
    });

    if (typeof /** @type {any} */ (bodySource).getReader === 'function') {
        const reader = /** @type {ReadableStream} */ (bodySource).getReader();
        const onAbortCancel = () => {
            Promise.resolve(reader.cancel(signal?.reason)).catch(() => {});
        };
        signal?.addEventListener('abort', onAbortCancel, { once: true });
        let completedAll = false;
        try {
            while (!isTerminated() && !h2Stream.destroyed) {
                const { done, value } = await reader.read();
                if (done) {
                    completedAll = true;
                    break;
                }
                if (value) await writeChunk(value);
            }
        } finally {
            signal?.removeEventListener('abort', onAbortCancel);
            if (!completedAll) {
                try { await reader.cancel(signal?.reason); } catch { /* ignore */ }
            }
            try { reader.releaseLock(); } catch { /* ignore */ }
        }
    } else {
        for await (const chunk of /** @type {AsyncIterable<any>} */ (bodySource)) {
            if (isTerminated() || h2Stream.destroyed) break;
            if (chunk) await writeChunk(chunk);
        }
    }

    if (!isTerminated() && !h2Stream.destroyed && !h2Stream.writableEnded) {
        h2Stream.end();
    }
}

/**
 * Execute a single HTTP/2 request over a pre-negotiated ALPN `h2` TLS socket
 * using a dedicated one-shot `ClientHttp2Session` with active PING/ACK keepalive.
 *
 * @param {object} options
 * @param {import('node:tls').TLSSocket} options.tlsSocket
 * @param {URL} options.url
 * @param {string} options.method
 * @param {Array<[string, string]>} options.headers
 * @param {Uint8Array | import('node:stream').Readable | ReadableStream | null} options.body
 * @param {AbortSignal | null | undefined} [options.signal]
 * @param {number} [options.pingIntervalMs]
 * @returns {Promise<{ status: number, statusText: string, headers: Headers, body: ReadableStream<Uint8Array> | null, release: () => void }>}
 */
export function sendH2Request({
    tlsSocket,
    url,
    method,
    headers,
    body,
    signal = undefined,
    pingIntervalMs = DEFAULT_H2_PING_INTERVAL_MS,
}) {
    if (signal?.aborted) {
        try { tlsSocket.destroy(); } catch { /* ignore */ }
        return Promise.reject(createFetchAbortError(signal.reason));
    }

    return new Promise((resolve, reject) => {
        let settledHeaders = false;
        let streamEndedCleanly = false;
        let wireEndReceived = false;
        let requestBodySent = body === null || body === undefined;
        let terminated = false;
        let pingIntervalTimer = null;
        let pingInFlight = false;
        let lastInboundActivityAt = Date.now();
        /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
        let streamController = null;
        /** @type {import('node:http2').ClientHttp2Session | null} */
        let session = null;
        /** @type {import('node:http2').ClientHttp2Stream | null} */
        let reqStream = null;

        const runtimeSupportsWirePing = typeof globalThis.Deno === 'undefined';

        const hasReceivedAllResponseFrames = () => Boolean(
            wireEndReceived
            || streamEndedCleanly
            || reqStream?.readableEnded
            || /** @type {any} */ (reqStream)?._readableState?.ended,
        );

        const clearPingTimers = () => {
            if (pingIntervalTimer) {
                clearTimeout(pingIntervalTimer);
                pingIntervalTimer = null;
            }
            pingInFlight = false;
        };

        const teardown = ({ cancelStream = false, error = null } = {}) => {
            if (terminated) return;
            terminated = true;
            clearPingTimers();
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }

            if (streamController && !streamEndedCleanly) {
                const ctrl = streamController;
                streamController = null;
                try {
                    ctrl.error(error || createFetchAbortError(signal?.reason));
                } catch { /* already closed */ }
            }

            if (reqStream && !reqStream.destroyed) {
                try {
                    if (cancelStream) {
                        reqStream.close(NGHTTP2_CANCEL);
                    }
                    reqStream.destroy();
                } catch { /* ignore */ }
            }
            if (session && !session.destroyed) {
                try {
                    if (error) {
                        session.destroy(error);
                    } else {
                        session.close();
                        // Ensure idle one-shot socket closes promptly after stream completion.
                        session.destroy();
                    }
                } catch { /* ignore */ }
            }
            if (tlsSocket && !tlsSocket.destroyed) {
                try { tlsSocket.destroy(); } catch { /* ignore */ }
            }
        };

        const failRequest = (err, { cancelStream = false } = {}) => {
            if (terminated) return;
            const normalizedError = normalizeTransportError(err, 'HTTP/2 transport error');
            teardown({ cancelStream, error: normalizedError });
            if (!settledHeaders) {
                settledHeaders = true;
                reject(normalizedError);
            } else if (streamController) {
                try { streamController.error(normalizedError); } catch { /* already closed */ }
                streamController = null;
            }
        };

        function onAbort() {
            const abortErr = createFetchAbortError(signal?.reason);
            failRequest(abortErr, { cancelStream: true });
        }

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        // Attach defensive error handler to raw socket immediately so asynchronous
        // TLS errors never surface as unhandled EventEmitter exceptions.
        tlsSocket.on('error', (err) => {
            failRequest(err);
        });

        try {
            session = http2.connect(url.origin, {
                createConnection: () => tlsSocket,
                maxSessionMemory: H2_MAX_SESSION_MEMORY_MB,
                settings: {
                    enablePush: false,
                    initialWindowSize: DEFAULT_H2_INITIAL_WINDOW_BYTES,
                },
            });
            if (typeof session.setLocalWindowSize === 'function') {
                session.setLocalWindowSize(DEFAULT_H2_INITIAL_WINDOW_BYTES);
            }
        } catch (err) {
            failRequest(err);
            return;
        }

        session.on('error', (err) => {
            failRequest(err);
        });

        session.on('frameError', (frameType, errorCode) => {
            failRequest(new Error(`HTTP/2 session frame error (type=${frameType}, code=${errorCode})`));
        });

        session.on('goaway', (errorCode, lastStreamID, opaqueData) => {
            if (streamEndedCleanly) return;
            if (errorCode !== NGHTTP2_NO_ERROR) {
                const detail = opaqueData && opaqueData.length ? `: ${opaqueData.toString('utf8')}` : '';
                failRequest(new Error(`HTTP/2 upstream sent GOAWAY (code=${errorCode})${detail}`));
                return;
            }
            if (reqStream && typeof reqStream.id === 'number' && reqStream.id > 0 && lastStreamID < reqStream.id) {
                failRequest(Object.assign(new Error('HTTP/2 peer refused stream via GOAWAY'), {
                    code: 'ECONNRESET',
                }));
            }
        });

        session.on('close', () => {
            if (!terminated && !streamEndedCleanly && !hasReceivedAllResponseFrames()) {
                failRequest(Object.assign(new Error('HTTP/2 connection closed before response completed'), {
                    code: 'ECONNRESET',
                }));
            }
        });

        const outgoingHeaders = buildH2OutgoingHeaders(url, method, headers);
        const endStreamOnHeaders = body === null || body === undefined;
        try {
            reqStream = session.request(outgoingHeaders, { endStream: endStreamOnHeaders });
        } catch (err) {
            failRequest(err);
            return;
        }

        reqStream.on('error', (err) => {
            failRequest(err);
        });

        reqStream.on('frameError', (frameType, errorCode) => {
            failRequest(new Error(`HTTP/2 stream frame error (type=${frameType}, code=${errorCode})`));
        });

        reqStream.on('aborted', () => {
            if (!streamEndedCleanly && !hasReceivedAllResponseFrames()) {
                failRequest(Object.assign(new Error('HTTP/2 stream aborted prematurely by peer'), {
                    code: 'ECONNRESET',
                }));
            }
        });

        reqStream.on('close', () => {
            if (terminated || streamEndedCleanly) return;
            const rstCode = reqStream?.rstCode ?? NGHTTP2_NO_ERROR;
            if (rstCode !== NGHTTP2_NO_ERROR) {
                failRequest(Object.assign(new Error(`HTTP/2 stream reset by peer (rstCode=${rstCode})`), {
                    code: 'ERR_HTTP2_STREAM_ERROR',
                    rstCode,
                }));
                return;
            }
            if (hasReceivedAllResponseFrames()) {
                return;
            }
            failRequest(Object.assign(new Error('HTTP/2 stream closed before end-of-stream'), {
                code: 'ECONNRESET',
            }));
        });

        const canUseWirePing = Boolean(
            runtimeSupportsWirePing
            && Number.isFinite(pingIntervalMs)
            && pingIntervalMs > 0
            && typeof session.ping === 'function',
        );
        const effectiveInterval = canUseWirePing ? Math.max(50, Math.floor(pingIntervalMs)) : 0;

        const scheduleNextPing = () => {
            if (!canUseWirePing || !requestBodySent) return;
            if (terminated || streamEndedCleanly || hasReceivedAllResponseFrames() || !session || session.closed || session.destroyed) {
                clearPingTimers();
                return;
            }
            // Once response headers have arrived, pause keepalive timers whenever
            // downstream is not actively pulling the body so unconsumed Response
            // objects neither retain an active timer root nor ping forever.
            if (settledHeaders && reqStream?.isPaused()) {
                if (pingIntervalTimer) {
                    clearTimeout(pingIntervalTimer);
                    pingIntervalTimer = null;
                }
                return;
            }
            if (pingIntervalTimer || pingInFlight) {
                return;
            }
            pingIntervalTimer = setTimeout(() => {
                pingIntervalTimer = null;
                if (terminated || streamEndedCleanly || hasReceivedAllResponseFrames() || !session || session.closed || session.destroyed) {
                    clearPingTimers();
                    return;
                }
                if (settledHeaders && reqStream?.isPaused()) {
                    return;
                }
                if (pingInFlight) {
                    return;
                }
                // Skip redundant PING frames when inbound frames arrived within the interval.
                if ((Date.now() - lastInboundActivityAt) < Math.floor(effectiveInterval * 0.8)) {
                    scheduleNextPing();
                    return;
                }
                pingInFlight = true;
                try {
                    const dispatched = session.ping((err) => {
                        pingInFlight = false;
                        if (terminated || streamEndedCleanly) return;
                        if (err) {
                            if (!hasReceivedAllResponseFrames()) {
                                failRequest(err);
                            }
                            return;
                        }
                        lastInboundActivityAt = Date.now();
                        scheduleNextPing();
                    });
                    if (!dispatched) {
                        pingInFlight = false;
                        scheduleNextPing();
                    }
                } catch (pingErr) {
                    pingInFlight = false;
                    if (!terminated && !streamEndedCleanly && !hasReceivedAllResponseFrames()) {
                        failRequest(pingErr);
                    }
                }
            }, effectiveInterval);
            pingIntervalTimer.unref?.();
        };

        if (requestBodySent) {
            scheduleNextPing();
        }

        reqStream.on('response', (rawHeaders, flags = 0) => {
            if (terminated || settledHeaders) return;
            lastInboundActivityAt = Date.now();

            const { status, statusText, headers: responseHeaders } = parseH2IncomingHeaders(rawHeaders);
            if (!Number.isInteger(status) || status < 200 || status > 599) {
                failRequest(Object.assign(new Error(`Invalid HTTP/2 response status: ${status}`), {
                    code: 'EPROTO',
                }), { cancelStream: true });
                return;
            }
            settledHeaders = true;

            const endStreamOnResponse = (Number(flags) & (NGHTTP2_FLAG_END_STREAM ?? 0x1)) !== 0;
            if (endStreamOnResponse) {
                wireEndReceived = true;
            }

            const isNullBodyResponse = method === 'HEAD'
                || status === 204
                || status === 205
                || status === 304;

            if (isNullBodyResponse) {
                streamEndedCleanly = true;
                wireEndReceived = true;
                teardown();
                resolve({ status, statusText, headers: responseHeaders, body: null, release: () => {} });
                return;
            }

            if (endStreamOnResponse) {
                streamEndedCleanly = true;
                teardown();
                const emptyBody = new ReadableStream({
                    start(controller) {
                        controller.close();
                    },
                });
                resolve({ status, statusText, headers: responseHeaders, body: emptyBody, release: () => {} });
                return;
            }

            // Pause until consumer pulls from the Web ReadableStream so large bodies
            // respect downstream backpressure, and suspend idle PING timers while paused.
            reqStream.pause();
            if (pingIntervalTimer && !pingInFlight) {
                clearTimeout(pingIntervalTimer);
                pingIntervalTimer = null;
            }

            const rawContentLength = responseHeaders.get('content-length');
            const declaredContentLength = rawContentLength !== null && /^\d+$/.test(rawContentLength.trim())
                ? Number(rawContentLength.trim())
                : null;
            let windowExpanded = false;
            let deliveredBytes = 0;

            const maybeExpandFlowControlWindow = () => {
                if (windowExpanded || terminated || streamEndedCleanly || hasReceivedAllResponseFrames()) {
                    return;
                }
                if (declaredContentLength !== null && declaredContentLength <= DEFAULT_H2_INITIAL_WINDOW_BYTES) {
                    return;
                }
                if (!session || session.closed || session.destroyed) {
                    return;
                }
                windowExpanded = true;
                try {
                    if (typeof session.settings === 'function') {
                        session.settings({ initialWindowSize: DEFAULT_H2_STREAMING_WINDOW_BYTES });
                    }
                    if (typeof session.setLocalWindowSize === 'function') {
                        session.setLocalWindowSize(DEFAULT_H2_STREAMING_WINDOW_BYTES);
                    }
                } catch (err) {
                    const code = /** @type {any} */ (err)?.code;
                    if (code !== 'ERR_HTTP2_INVALID_SESSION' && code !== 'ERR_HTTP2_GOAWAY_SESSION') {
                        failRequest(err, { cancelStream: true });
                    }
                }
            };

            const webBody = new ReadableStream({
                start(controller) {
                    streamController = controller;

                    reqStream.on('data', (chunk) => {
                        if (terminated || !streamController) return;
                        lastInboundActivityAt = Date.now();
                        const bytes = Buffer.isBuffer(chunk)
                            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                            : (types.isUint8Array(chunk) ? chunk : new Uint8Array(Buffer.from(chunk)));
                        deliveredBytes += bytes.byteLength;
                        if (declaredContentLength === null && deliveredBytes >= H2_WINDOW_EXPAND_THRESHOLD_BYTES) {
                            maybeExpandFlowControlWindow();
                        }
                        try {
                            streamController.enqueue(bytes);
                            if ((streamController.desiredSize ?? 0) <= -STREAM_BACKPRESSURE_HIGH_WATER_MARK_BYTES) {
                                reqStream?.pause();
                                if (pingIntervalTimer && !pingInFlight) {
                                    clearTimeout(pingIntervalTimer);
                                    pingIntervalTimer = null;
                                }
                            }
                        } catch {
                            teardown({ cancelStream: true });
                        }
                    });

                    reqStream.on('end', () => {
                        wireEndReceived = true;
                        if (terminated) return;
                        streamEndedCleanly = true;
                        const ctrl = streamController;
                        streamController = null;
                        teardown();
                        if (ctrl) {
                            try { ctrl.close(); } catch { /* ignore */ }
                        }
                    });
                },
                pull() {
                    if (terminated || !reqStream) {
                        return;
                    }
                    if (reqStream.destroyed) {
                        if (hasReceivedAllResponseFrames() && streamController) {
                            let chunk;
                            while ((chunk = reqStream.read()) !== null) {
                                const bytes = Buffer.isBuffer(chunk)
                                    ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                                    : (types.isUint8Array(chunk) ? chunk : new Uint8Array(Buffer.from(chunk)));
                                try {
                                    streamController.enqueue(bytes);
                                } catch {
                                    teardown({ cancelStream: true });
                                    return;
                                }
                            }
                            wireEndReceived = true;
                            streamEndedCleanly = true;
                            const ctrl = streamController;
                            streamController = null;
                            teardown();
                            try { ctrl.close(); } catch { /* ignore */ }
                        }
                        return;
                    }
                    if (declaredContentLength !== null && declaredContentLength > DEFAULT_H2_INITIAL_WINDOW_BYTES) {
                        maybeExpandFlowControlWindow();
                    }
                    reqStream.resume();
                    scheduleNextPing();
                },
                cancel() {
                    streamEndedCleanly = true;
                    streamController = null;
                    teardown({ cancelStream: true });
                },
            }, new ByteLengthQueuingStrategy({ highWaterMark: 0 }));

            resolve({
                status,
                statusText,
                headers: responseHeaders,
                body: webBody,
                release: () => teardown({ cancelStream: true }),
            });
        });

        if (!endStreamOnHeaders) {
            void writeH2RequestBody(reqStream, body, () => terminated, signal).then(() => {
                requestBodySent = true;
                scheduleNextPing();
            }, (err) => {
                failRequest(err, { cancelStream: true });
            });
        }
    });
}
