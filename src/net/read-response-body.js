// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import { createFetchAbortError } from '../util/node-fetch.js';

// downstream-limit(hardware): bounds single decompressed HTTP response buffered in V8 heap below ERR_STRING_TOO_LONG and container RAM exhaustion
export const DEFAULT_MAX_RESPONSE_BODY_BYTES = 64 * 1024 * 1024;

export class ResponseBodyTooLargeError extends Error {
    /**
     * @param {number} maxBytes
     * @param {number} [receivedBytes]
     */
    constructor(maxBytes, receivedBytes) {
        const message = Number.isFinite(receivedBytes)
            ? `Upstream response body exceeded ${maxBytes} bytes (received at least ${receivedBytes} bytes).`
            : `Upstream response body exceeded ${maxBytes} bytes.`;
        super(message);
        this.name = 'ResponseBodyTooLargeError';
        this.code = 'RESPONSE_BODY_TOO_LARGE';
        this.status = 502;
        this.statusCode = 502;
        this.maxBytes = maxBytes;
        if (Number.isFinite(receivedBytes)) {
            this.receivedBytes = receivedBytes;
        }
    }
}

/**
 * Return true when `error` (or any nested `cause`) represents an abort error
 * from Node, Fetch API, or node-fetch.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isAbortError(error) {
    const seen = new Set();
    let cursor = error;
    while (cursor && typeof cursor === 'object' && !seen.has(cursor)) {
        seen.add(cursor);
        // @ts-ignore — inspect standard and node-fetch abort shapes.
        if (cursor.name === 'AbortError' || cursor.code === 'ABORT_ERR' || cursor.type === 'aborted') {
            return true;
        }
        // @ts-ignore
        cursor = cursor.cause;
    }
    return false;
}

/**
 * Immediately cancel or destroy a fetch response body stream without leaking
 * unhandled stream errors or promise rejections.
 *
 * @param {any} response
 */
export function destroyResponseBody(response) {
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
 * Create an `AbortController` that aborts when an Express response closes
 * before finishing (`!expressResponse.writableEnded`), indicating client
 * disconnect. Call `cleanup()` in a `finally` block once handling completes.
 *
 * @param {import('express').Response | null | undefined} expressResponse
 * @returns {{ controller: AbortController, signal: AbortSignal, cleanup: () => void }}
 */
export function createDisconnectAbortController(expressResponse) {
    const controller = new AbortController();
    if (!expressResponse || typeof expressResponse.once !== 'function') {
        return { controller, signal: controller.signal, cleanup: () => {} };
    }
    if (expressResponse.destroyed && !expressResponse.writableEnded) {
        controller.abort();
        return { controller, signal: controller.signal, cleanup: () => {} };
    }
    const onClose = () => {
        if (!expressResponse.writableEnded) {
            controller.abort();
        }
    };
    expressResponse.once('close', onClose);
    const cleanup = () => {
        expressResponse.off?.('close', onClose);
    };
    return { controller, signal: controller.signal, cleanup };
}

function assertValidMaxBytes(maxBytes) {
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
        throw new RangeError('maxBytes must be a positive finite number.');
    }
}

function assertValidBudget(budget) {
    if (budget === null || budget === undefined) {
        return;
    }
    if (typeof budget !== 'object' || typeof budget.remaining !== 'number' || !Number.isFinite(budget.remaining)) {
        throw new TypeError('budget must be an object with a finite numeric remaining property.');
    }
}

function checkUncompressedContentLength(response, maxBytes, budget) {
    const rawEncoding = String(response?.headers?.get?.('content-encoding') || '').trim().toLowerCase();
    if (rawEncoding && rawEncoding !== 'identity') {
        return;
    }
    const rawLength = response?.headers?.get?.('content-length');
    if (typeof rawLength !== 'string') {
        return;
    }
    const trimmed = rawLength.trim();
    if (!/^\d+$/.test(trimmed)) {
        return;
    }
    const declaredBytes = Number(trimmed);
    if (!Number.isFinite(declaredBytes)) {
        return;
    }
    const effectiveLimit = budget ? Math.min(maxBytes, budget.remaining) : maxBytes;
    if (declaredBytes > effectiveLimit) {
        if (budget) {
            budget.remaining -= declaredBytes;
        }
        destroyResponseBody(response);
        throw new ResponseBodyTooLargeError(maxBytes, declaredBytes);
    }
}

function toBufferChunk(chunk) {
    if (Buffer.isBuffer(chunk)) {
        return chunk;
    }
    if (typeof chunk === 'string') {
        return Buffer.from(chunk, 'utf8');
    }
    if (ArrayBuffer.isView(chunk)) {
        return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    if (chunk instanceof ArrayBuffer) {
        return Buffer.from(chunk);
    }
    return Buffer.from(chunk);
}

function raceWithAbort(promise, signal, onAbortAction = null) {
    if (!signal) {
        return promise;
    }
    if (signal.aborted) {
        onAbortAction?.();
        Promise.resolve(promise).catch(() => {});
        return Promise.reject(createFetchAbortError(signal.reason));
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
            if (settled) return;
            settled = true;
            onAbortAction?.();
            reject(createFetchAbortError(signal.reason));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(promise).then(
            (value) => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (err) => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', onAbort);
                if (signal.aborted || isAbortError(err)) {
                    reject(createFetchAbortError(signal.reason ?? err));
                    return;
                }
                reject(err);
            },
        );
    });
}

function consumeChunkWithinLimit(chunkBytes, totalBytes, maxBytes, budget) {
    const nextTotal = totalBytes + chunkBytes;
    if (budget) {
        budget.remaining -= chunkBytes;
        if (budget.remaining < 0) {
            return { exceeded: true, nextTotal };
        }
    }
    if (nextTotal > maxBytes) {
        return { exceeded: true, nextTotal };
    }
    return { exceeded: false, nextTotal };
}

async function readWebReadableStream(body, maxBytes, budget, signal) {
    const reader = body.getReader();
    const chunks = [];
    let totalBytes = 0;
    const cancelReader = () => {
        Promise.resolve(reader.cancel()).catch(() => {});
    };
    try {
        while (true) {
            if (signal?.aborted) {
                cancelReader();
                throw createFetchAbortError(signal.reason);
            }
            const { done, value } = await raceWithAbort(reader.read(), signal, cancelReader);
            if (signal?.aborted) {
                cancelReader();
                throw createFetchAbortError(signal.reason);
            }
            if (done) {
                break;
            }
            if (value === undefined || value === null) {
                continue;
            }
            const buf = toBufferChunk(value);
            const check = consumeChunkWithinLimit(buf.byteLength, totalBytes, maxBytes, budget);
            totalBytes = check.nextTotal;
            if (check.exceeded) {
                await Promise.resolve(reader.cancel()).catch(() => {});
                throw new ResponseBodyTooLargeError(maxBytes, totalBytes);
            }
            chunks.push(buf);
        }
        return Buffer.concat(chunks, totalBytes);
    } finally {
        try {
            reader.releaseLock();
        } catch {
            // Stream already cancelled or errored.
        }
    }
}

function readNodeReadableStream(response, body, maxBytes, budget, signal) {
    if (body.destroyed && !body.readableEnded) {
        return Promise.reject(
            signal?.aborted
                ? createFetchAbortError(signal.reason)
                : new Error('Upstream response stream closed prematurely.'),
        );
    }
    return new Promise((resolve, reject) => {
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
            const buf = toBufferChunk(chunk);
            const check = consumeChunkWithinLimit(buf.byteLength, totalBytes, maxBytes, budget);
            totalBytes = check.nextTotal;
            if (check.exceeded) {
                finishError(new ResponseBodyTooLargeError(maxBytes, totalBytes));
                destroyResponseBody(response);
                return;
            }
            chunks.push(buf);
        };

        const onEnd = () => {
            if (settled) return;
            if (signal?.aborted) {
                finishError(createFetchAbortError(signal.reason));
                return;
            }
            settled = true;
            cleanup();
            resolve(Buffer.concat(chunks, totalBytes));
        };

        const onError = (err) => {
            if (signal?.aborted || isAbortError(err)) {
                finishError(createFetchAbortError(signal?.reason ?? err));
                return;
            }
            finishError(err);
        };

        const onClose = () => {
            if (settled) return;
            if (signal?.aborted) {
                finishError(createFetchAbortError(signal.reason));
                return;
            }
            if (!body.readableEnded) {
                finishError(new Error('Upstream response stream closed prematurely.'));
            }
        };

        const onAbort = () => {
            finishError(createFetchAbortError(signal?.reason));
            destroyResponseBody(response);
        };

        body.on('data', onData);
        body.on('end', onEnd);
        body.on('error', onError);
        body.on('close', onClose);
        signal?.addEventListener?.('abort', onAbort, { once: true });
    });
}

async function readAsyncIterableStream(response, body, maxBytes, budget, signal) {
    const iterator = body[Symbol.asyncIterator]();
    const chunks = [];
    let totalBytes = 0;
    const cancelIterator = () => {
        destroyResponseBody(response);
        if (typeof iterator.return === 'function') {
            Promise.resolve(iterator.return()).catch(() => {});
        }
    };
    while (true) {
        if (signal?.aborted) {
            cancelIterator();
            throw createFetchAbortError(signal.reason);
        }
        const { done, value } = await raceWithAbort(iterator.next(), signal, cancelIterator);
        if (signal?.aborted) {
            cancelIterator();
            throw createFetchAbortError(signal.reason);
        }
        if (done) {
            break;
        }
        if (value === undefined || value === null) {
            continue;
        }
        const buf = toBufferChunk(value);
        const check = consumeChunkWithinLimit(buf.byteLength, totalBytes, maxBytes, budget);
        totalBytes = check.nextTotal;
        if (check.exceeded) {
            cancelIterator();
            throw new ResponseBodyTooLargeError(maxBytes, totalBytes);
        }
        chunks.push(buf);
    }
    return Buffer.concat(chunks, totalBytes);
}

/**
 * Stream an HTTP response body into a single `Buffer` without silent truncation.
 * Destroys the underlying stream and throws `ResponseBodyTooLargeError` (status 502)
 * as soon as the decompressed byte count exceeds `maxBytes` (or `budget.remaining`).
 *
 * @param {any} response
 * @param {{ maxBytes?: number, budget?: { remaining: number } | null, signal?: AbortSignal | null }} [options]
 * @returns {Promise<Buffer>}
 */
export async function readResponseBuffer(
    response,
    { maxBytes = DEFAULT_MAX_RESPONSE_BODY_BYTES, budget = null, signal = null } = {},
) {
    if (!response || typeof response !== 'object') {
        throw new TypeError('Expected a fetch Response object.');
    }
    assertValidMaxBytes(maxBytes);
    assertValidBudget(budget);

    if (signal?.aborted) {
        destroyResponseBody(response);
        throw createFetchAbortError(signal.reason);
    }

    checkUncompressedContentLength(response, maxBytes, budget);

    const body = response.body;
    if (body === null) {
        return Buffer.alloc(0);
    }
    if (body && typeof body.getReader === 'function') {
        return await readWebReadableStream(body, maxBytes, budget, signal);
    }
    if (body && typeof body.on === 'function') {
        return await readNodeReadableStream(response, body, maxBytes, budget, signal);
    }
    if (body && typeof body[Symbol.asyncIterator] === 'function') {
        return await readAsyncIterableStream(response, body, maxBytes, budget, signal);
    }

    throw new TypeError('Unsupported response body stream.');
}

/**
 * Stream an HTTP response body into a UTF-8 string without silent truncation.
 *
 * @param {any} response
 * @param {{ maxBytes?: number, budget?: { remaining: number } | null, signal?: AbortSignal | null }} [options]
 * @returns {Promise<string>}
 */
export async function readResponseText(response, options) {
    const buffer = await readResponseBuffer(response, options);
    return new TextDecoder('utf-8').decode(buffer);
}

/**
 * Stream and parse a JSON HTTP response body without silent truncation.
 *
 * @param {any} response
 * @param {{ maxBytes?: number, budget?: { remaining: number } | null, signal?: AbortSignal | null }} [options]
 * @returns {Promise<any>}
 */
export async function readResponseJson(response, options) {
    const text = await readResponseText(response, options);
    return JSON.parse(text);
}
