// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { ByteLengthQueuingStrategy, ReadableStream } from 'node:stream/web';
import types from 'node:util/types';
import { createFetchAbortError } from './abort.js';

// Demand-driven Web ReadableStream backpressure ceiling (256 KiB unread bytes).
// `ByteLengthQueuingStrategy({ highWaterMark: 0 })` avoids eager pulling before
// the caller consumes `response.body` while eliminating per-chunk pause/resume
// churn during active streaming.
const STREAM_BACKPRESSURE_HIGH_WATER_MARK_BYTES = 256 * 1024;

function normalizeTransportError(err, fallbackMessage) {
    if ((typeof Error.isError === 'function' && Error.isError(err)) || types.isNativeError(err)) {
        return /** @type {Error} */ (err);
    }
    if (err && typeof err === 'object' && typeof err.message === 'string') {
        return /** @type {Error} */ (err);
    }
    return new Error(String(err || fallbackMessage));
}

const UNPOOLED_HTTP_AGENT = new http.Agent({ keepAlive: false });
const UNPOOLED_HTTPS_AGENT = new https.Agent({ keepAlive: false });

/**
 * Convert Node's `IncomingMessage` headers (`rawHeaders`) into a Web `Headers`
 * object while preserving multi-value headers (`Set-Cookie`, etc.).
 *
 * @param {import('node:http').IncomingMessage} res
 * @returns {Headers}
 */
function parseH1IncomingHeaders(res) {
    const headers = new Headers();
    const raw = Array.isArray(res.rawHeaders) ? res.rawHeaders : [];
    if (raw.length >= 2) {
        for (let i = 0; i + 1 < raw.length; i += 2) {
            const name = raw[i];
            const value = raw[i + 1];
            if (name) {
                headers.append(name, value ?? '');
            }
        }
        return headers;
    }

    for (const [name, value] of Object.entries(res.headers || {})) {
        if (!name || value === undefined) continue;
        if (Array.isArray(value)) {
            for (const item of value) {
                headers.append(name, String(item));
            }
        } else {
            headers.append(name, String(value));
        }
    }
    return headers;
}

/**
 * Write a request body into a Node `http.ClientRequest` with backpressure.
 *
 * @param {import('node:http').ClientRequest} req
 * @param {Uint8Array | import('node:stream').Readable | ReadableStream | null} bodySource
 * @param {() => boolean} isTerminated
 * @returns {Promise<void>}
 */
async function writeH1RequestBody(req, bodySource, isTerminated, signal) {
    if (bodySource === null || bodySource === undefined) {
        if (!isTerminated() && !req.destroyed && !req.writableEnded) {
            req.end();
        }
        return;
    }

    if (types.isUint8Array(bodySource) || Buffer.isBuffer(bodySource)) {
        if (isTerminated() || req.destroyed) return;
        const buf = Buffer.isBuffer(bodySource)
            ? bodySource
            : Buffer.from(bodySource.buffer, bodySource.byteOffset, bodySource.byteLength);
        if (buf.byteLength === 0) {
            req.end();
        } else {
            req.end(buf);
        }
        return;
    }

    const writeChunk = (chunk) => new Promise((resolve, reject) => {
        if (isTerminated() || req.destroyed) {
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
            req.off('error', onError);
            req.off('close', onClose);
            req.off('drain', onDrain);
        };
        req.once('error', onError);
        req.once('close', onClose);
        const ok = req.write(buf);
        if (ok) {
            cleanup();
            resolve();
        } else {
            req.once('drain', onDrain);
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
            while (!isTerminated() && !req.destroyed) {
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
            if (isTerminated() || req.destroyed) break;
            if (chunk) await writeChunk(chunk);
        }
    }

    if (!isTerminated() && !req.destroyed && !req.writableEnded) {
        req.end();
    }
}

/**
 * Execute an HTTP/1.1 request over:
 *   1. A pre-dialed `net.Socket` or `tls.TLSSocket` (from ALPN fallback or SOCKS/direct dial),
 *   2. An HTTP/HTTPS forward proxy for plain `http://` targets, or
 *   3. An explicit caller-provided `http.Agent` (for custom test/SDK agents).
 *
 * @param {object} options
 * @param {URL} options.url
 * @param {string} options.method
 * @param {Array<[string, string]>} options.headers
 * @param {Uint8Array | import('node:stream').Readable | ReadableStream | null} options.body
 * @param {AbortSignal | null | undefined} [options.signal]
 * @param {import('node:net').Socket | null} [options.preDialedSocket]
 * @param {string} [options.forwardProxyUrl]
 * @param {import('node:http').Agent | undefined} [options.customAgent]
 * @returns {Promise<{ status: number, statusText: string, headers: Headers, body: ReadableStream<Uint8Array> | null, release: () => void }>}
 */
export function sendH1Request({
    url,
    method,
    headers,
    body,
    signal = undefined,
    preDialedSocket = null,
    forwardProxyUrl = '',
    customAgent = undefined,
    ca = undefined,
    rejectUnauthorized = true,
}) {
    if (signal?.aborted) {
        if (preDialedSocket && !preDialedSocket.destroyed) {
            try { preDialedSocket.destroy(); } catch { /* ignore */ }
        }
        return Promise.reject(createFetchAbortError(signal.reason));
    }

    return new Promise((resolve, reject) => {
        let settledHeaders = false;
        let streamEndedCleanly = false;
        let terminated = false;
        /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
        let streamController = null;
        /** @type {import('node:http').ClientRequest | null} */
        let req = null;
        /** @type {import('node:http').IncomingMessage | null} */
        let incomingRes = null;

        const teardown = ({ destroySocket = false, error = null } = {}) => {
            if (terminated) return;
            terminated = true;
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            if (streamController && !streamEndedCleanly) {
                const ctrl = streamController;
                streamController = null;
                try {
                    ctrl.error(error || createFetchAbortError(signal?.reason));
                } catch { /* ignore */ }
            }
            if (destroySocket) {
                if (incomingRes && !incomingRes.destroyed) {
                    try { incomingRes.destroy(); } catch { /* ignore */ }
                }
                if (req && !req.destroyed) {
                    try { req.destroy(); } catch { /* ignore */ }
                }
                if (preDialedSocket && !preDialedSocket.destroyed) {
                    try { preDialedSocket.destroy(); } catch { /* ignore */ }
                }
            }
        };

        const failRequest = (err) => {
            if (terminated) return;
            const normalizedError = normalizeTransportError(err, 'HTTP/1.1 transport error');
            const alreadySettled = settledHeaders;
            teardown({ destroySocket: true, error: normalizedError });
            if (!alreadySettled) {
                settledHeaders = true;
                reject(normalizedError);
            }
        };

        function onAbort() {
            failRequest(createFetchAbortError(signal?.reason));
        }

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        if (preDialedSocket) {
            preDialedSocket.on('error', (err) => {
                failRequest(err);
            });
        }

        /** @type {Record<string, string | string[]>} */
        const outgoingHeaders = Object.create(null);
        /** @type {Map<string, string>} */
        const canonicalHeaderNames = new Map();
        let hasHost = false;
        let hasConnection = false;
        let hasProxyAuth = false;
        let hasProxyConnection = false;

        for (const [rawName, rawValue] of headers) {
            const name = String(rawName || '').trim();
            if (!name) continue;
            const lower = name.toLowerCase();
            if (lower === 'host') hasHost = true;
            if (lower === 'connection') hasConnection = true;
            if (lower === 'proxy-authorization') hasProxyAuth = true;
            if (lower === 'proxy-connection') hasProxyConnection = true;

            let canonical = canonicalHeaderNames.get(lower);
            if (!canonical) {
                canonical = name;
                canonicalHeaderNames.set(lower, canonical);
            }

            const existing = outgoingHeaders[canonical];
            if (existing === undefined) {
                outgoingHeaders[canonical] = String(rawValue ?? '');
            } else if (Array.isArray(existing)) {
                existing.push(String(rawValue ?? ''));
            } else {
                outgoingHeaders[canonical] = [existing, String(rawValue ?? '')];
            }
        }

        if (!hasHost) {
            outgoingHeaders.Host = url.host;
        }
        if (!hasConnection && (preDialedSocket || !customAgent)) {
            outgoingHeaders.Connection = 'close';
        }

        let requestFn;
        /** @type {import('node:https').RequestOptions} */
        let requestOpts;

        if (forwardProxyUrl) {
            const parsedProxy = new URL(forwardProxyUrl);
            const isSecureProxy = parsedProxy.protocol === 'https:';
            const proxyHost = parsedProxy.hostname.replace(/^\[|\]$/g, '');
            const proxyPort = Number(parsedProxy.port) || (isSecureProxy ? 443 : 80);

            if (!hasProxyAuth && (parsedProxy.username || parsedProxy.password)) {
                const creds = `${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`;
                outgoingHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`;
            }
            if (!hasProxyConnection) {
                outgoingHeaders['Proxy-Connection'] = 'close';
            }

            requestFn = isSecureProxy ? https.request : http.request;
            requestOpts = {
                host: proxyHost,
                port: proxyPort,
                method,
                path: `${url.protocol}//${url.host}${url.pathname || '/'}${url.search || ''}`,
                headers: outgoingHeaders,
                agent: isSecureProxy ? UNPOOLED_HTTPS_AGENT : UNPOOLED_HTTP_AGENT,
                ...(isSecureProxy && !net.isIP(proxyHost) ? { servername: proxyHost } : {}),
                ...(isSecureProxy ? { rejectUnauthorized, ...(ca ? { ca } : {}) } : {}),
            };
        } else {
            const isSecureTarget = url.protocol === 'https:';
            const targetHost = url.hostname.replace(/^\[|\]$/g, '');
            const targetPort = Number(url.port) || (isSecureTarget ? 443 : 80);

            requestFn = isSecureTarget ? https.request : http.request;
            requestOpts = {
                protocol: url.protocol,
                hostname: targetHost,
                host: targetHost,
                port: targetPort,
                method,
                path: `${url.pathname || '/'}${url.search || ''}`,
                headers: outgoingHeaders,
                ...(isSecureTarget && !preDialedSocket ? { rejectUnauthorized, ...(ca ? { ca } : {}) } : {}),
                ...(preDialedSocket
                    ? {
                        agent: undefined,
                        createConnection: () => preDialedSocket,
                    }
                    : {
                        agent: customAgent !== undefined
                            ? customAgent
                            : (isSecureTarget ? UNPOOLED_HTTPS_AGENT : UNPOOLED_HTTP_AGENT),
                    }),
            };
        }

        try {
            req = requestFn(requestOpts);
        } catch (err) {
            failRequest(err);
            return;
        }

        req.on('error', (err) => {
            failRequest(err);
        });

        req.on('upgrade', (_res, upgradeSocket) => {
            try { upgradeSocket?.destroy(); } catch { /* ignore */ }
            failRequest(Object.assign(new Error('Unexpected HTTP 101 Switching Protocols response'), {
                code: 'EPROTO',
            }));
        });

        req.on('response', (res) => {
            if (terminated || settledHeaders) {
                try { res.destroy(); } catch { /* ignore */ }
                return;
            }
            const status = Number(res.statusCode ?? 200);
            if (!Number.isInteger(status) || status < 200 || status > 599) {
                try { res.destroy(); } catch { /* ignore */ }
                failRequest(Object.assign(new Error(`Invalid HTTP/1.1 response status: ${status}`), {
                    code: 'EPROTO',
                }));
                return;
            }
            incomingRes = res;
            settledHeaders = true;

            const statusText = res.statusMessage || http.STATUS_CODES[status] || '';
            const responseHeaders = parseH1IncomingHeaders(res);
            const isNullBodyResponse = method === 'HEAD'
                || status === 204
                || status === 205
                || status === 304;

            if (isNullBodyResponse) {
                streamEndedCleanly = true;
                res.resume();
                teardown({ destroySocket: Boolean(preDialedSocket) });
                resolve({ status, statusText, headers: responseHeaders, body: null, release: () => {} });
                return;
            }

            res.pause();

            res.on('error', (err) => {
                failRequest(err);
            });

            res.on('aborted', () => {
                if (!streamEndedCleanly) {
                    failRequest(Object.assign(new Error('HTTP/1.1 response aborted prematurely'), {
                        code: 'ECONNRESET',
                    }));
                }
            });

            res.on('close', () => {
                if (!terminated && !streamEndedCleanly && !res.complete) {
                    failRequest(Object.assign(new Error('HTTP/1.1 connection closed before response completed'), {
                        code: 'ECONNRESET',
                    }));
                }
            });

            const webBody = new ReadableStream({
                start(controller) {
                    streamController = controller;

                    res.on('data', (chunk) => {
                        if (terminated || !streamController) return;
                        const bytes = Buffer.isBuffer(chunk)
                            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                            : (types.isUint8Array(chunk) ? chunk : new Uint8Array(Buffer.from(chunk)));
                        try {
                            streamController.enqueue(bytes);
                            if ((streamController.desiredSize ?? 0) <= -STREAM_BACKPRESSURE_HIGH_WATER_MARK_BYTES) {
                                res.pause();
                            }
                        } catch {
                            teardown({ destroySocket: true });
                        }
                    });

                    res.on('end', () => {
                        if (terminated) return;
                        streamEndedCleanly = true;
                        const ctrl = streamController;
                        streamController = null;
                        teardown({ destroySocket: Boolean(preDialedSocket) });
                        if (ctrl) {
                            try { ctrl.close(); } catch { /* ignore */ }
                        }
                    });
                },
                pull() {
                    if (terminated) {
                        return;
                    }
                    if (res.destroyed) {
                        if (res.complete && streamController) {
                            let chunk;
                            while ((chunk = res.read()) !== null) {
                                const bytes = Buffer.isBuffer(chunk)
                                    ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                                    : (types.isUint8Array(chunk) ? chunk : new Uint8Array(Buffer.from(chunk)));
                                try {
                                    streamController.enqueue(bytes);
                                } catch {
                                    teardown({ destroySocket: true });
                                    return;
                                }
                            }
                            streamEndedCleanly = true;
                            const ctrl = streamController;
                            streamController = null;
                            teardown({ destroySocket: Boolean(preDialedSocket) });
                            try { ctrl.close(); } catch { /* ignore */ }
                        }
                        return;
                    }
                    res.resume();
                },
                cancel() {
                    streamEndedCleanly = true;
                    streamController = null;
                    teardown({ destroySocket: true });
                },
            }, new ByteLengthQueuingStrategy({ highWaterMark: 0 }));

            resolve({
                status,
                statusText,
                headers: responseHeaders,
                body: webBody,
                release: () => teardown({ destroySocket: true }),
            });
        });

        void writeH1RequestBody(req, body, () => terminated, signal).catch((err) => {
            failRequest(err);
        });
    });
}
