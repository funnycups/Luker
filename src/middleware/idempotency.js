import { Buffer } from 'node:buffer';

export const IDEMPOTENCY_HEADER = 'x-idempotency-key';
export const DEFAULT_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000;
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,128}$/;

/** @type {Set<Map<string, any>>} */
const activeStores = new Set();

function normalizePath(req) {
    const raw = req.originalUrl
        ? String(req.originalUrl)
        : `${req.baseUrl || ''}${req.path || ''}`;
    return raw.split('?')[0];
}

function normalizeContentType(headerValue) {
    if (typeof headerValue === 'string') {
        return headerValue;
    }
    if (Array.isArray(headerValue)) {
        return headerValue.join(', ');
    }
    if (headerValue !== undefined && headerValue !== null) {
        return String(headerValue);
    }
    return null;
}

function toBufferChunk(chunk, encoding) {
    if (chunk === undefined || chunk === null || typeof chunk === 'function') {
        return null;
    }
    if (Buffer.isBuffer(chunk)) {
        return chunk;
    }
    if (typeof chunk === 'string') {
        const enc = typeof encoding === 'string' ? encoding : 'utf8';
        return Buffer.from(chunk, enc);
    }
    if (ArrayBuffer.isView(chunk)) {
        return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    return Buffer.from(chunk);
}

function sendSnapshot(res, snapshot) {
    res.status(snapshot.status);
    if (snapshot.contentType) {
        res.setHeader('Content-Type', snapshot.contentType);
    } else {
        res.removeHeader('Content-Type');
    }

    if (snapshot.status === 204 || snapshot.status === 304 || res.req?.method === 'HEAD') {
        res.removeHeader('Content-Length');
        return res.end();
    }

    if (snapshot.body.length === 0) {
        return res.end();
    }

    return res.end(snapshot.body);
}

function isCacheableStatus(status) {
    return ((status >= 200 && status < 300) || (status >= 400 && status < 500))
        && status !== 413
        && status !== 429;
}

/**
 * Clears all cached and in-flight idempotency entries belonging to `handle`
 * across active middleware stores.
 *
 * @param {string} handle
 */
export function clearIdempotencyStoreForHandle(handle) {
    if (typeof handle !== 'string' || handle.length === 0) {
        return;
    }

    for (const store of activeStores) {
        for (const [key, entry] of store.entries()) {
            if (entry.handle === handle) {
                store.delete(key);
            }
        }
    }
}

/**
 * Creates Express middleware that coalesces concurrent duplicate requests and
 * replays cached 2xx/4xx responses keyed by `(handle, method, path, X-Idempotency-Key)`.
 * Requests without `X-Idempotency-Key` pass straight through.
 *
 * @param {{ ttlMs?: number, now?: () => number }} [options]
 * @returns {import('express').RequestHandler & { dispose: () => void }}
 */
export function createIdempotencyMiddleware({
    ttlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
    now = () => Date.now(),
} = {}) {
    /** @type {Map<string, any>} */
    const store = new Map();
    activeStores.add(store);

    const sweepTimer = setInterval(() => {
        const currentTime = now();
        for (const [key, entry] of store.entries()) {
            if (entry.state === 'completed' && currentTime >= entry.expiresAt) {
                store.delete(key);
            }
        }
    }, DEFAULT_SWEEP_INTERVAL_MS);

    if (typeof sweepTimer.unref === 'function') {
        sweepTimer.unref();
    }

    async function idempotencyMiddleware(req, res, next) {
        const rawKey = req.headers?.[IDEMPOTENCY_HEADER];
        if (rawKey === undefined) {
            return next();
        }

        if (typeof rawKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(rawKey)) {
            return res.status(400).json({
                code: 'invalid_idempotency_key',
                error: 'Invalid X-Idempotency-Key header. Expected 1 to 128 visible ASCII characters.',
            });
        }

        const handle = String(req.user?.profile?.handle || '');
        const method = String(req.method || 'GET').toUpperCase();
        const requestPath = normalizePath(req);
        const compositeKey = `${handle}\0${method}\0${requestPath}\0${rawKey}`;

        while (true) {
            const currentTime = now();
            const existing = store.get(compositeKey);

            if (existing) {
                if (existing.state === 'completed') {
                    if (currentTime >= existing.expiresAt) {
                        store.delete(compositeKey);
                    } else {
                        return sendSnapshot(res, existing.snapshot);
                    }
                } else if (existing.state === 'in_flight') {
                    let onWaiterClose;
                    const closedEarly = new Promise((resolve) => {
                        onWaiterClose = () => resolve({ kind: 'waiter_closed' });
                        res.once('close', onWaiterClose);
                    });
                    const outcome = await Promise.race([existing.promise, closedEarly]);
                    res.off('close', onWaiterClose);

                    if (outcome.kind === 'waiter_closed' || res.writableEnded || res.destroyed) {
                        return;
                    }
                    if (outcome.kind === 'aborted') {
                        continue;
                    }
                    return sendSnapshot(res, outcome.snapshot);
                }
            }

            let resolveFlight;
            const flightPromise = new Promise((resolve) => {
                resolveFlight = resolve;
            });
            const entry = {
                state: 'in_flight',
                handle,
                promise: flightPromise,
            };
            store.set(compositeKey, entry);

            let settled = false;
            const settle = (outcome) => {
                if (settled) return;
                settled = true;
                resolveFlight(outcome);
            };

            const chunks = [];
            let captured = false;
            let writeHeadContentType = null;
            const origWrite = res.write;
            const origEnd = res.end;
            const origWriteHead = res.writeHead;

            const restoreResponseMethods = () => {
                res.write = origWrite;
                res.end = origEnd;
                res.writeHead = origWriteHead;
            };

            const onLeaderClose = () => {
                if (captured || res.writableEnded) {
                    return;
                }
                restoreResponseMethods();
                if (store.get(compositeKey) === entry) {
                    store.delete(compositeKey);
                }
                settle({ kind: 'aborted', snapshot: null });
            };
            res.once('close', onLeaderClose);

            res.writeHead = function wrappedWriteHead(_statusCode, statusMessage, headersObj) {
                const hdrs = (typeof statusMessage === 'object' && statusMessage !== null)
                    ? statusMessage
                    : headersObj;
                if (hdrs && typeof hdrs === 'object') {
                    for (const [k, v] of Object.entries(hdrs)) {
                        if (k.toLowerCase() === 'content-type') {
                            writeHeadContentType = normalizeContentType(v);
                        }
                    }
                }
                return origWriteHead.apply(this, arguments);
            };

            res.write = function wrappedWrite(chunk, encoding) {
                const buf = toBufferChunk(chunk, encoding);
                if (buf && buf.length > 0) {
                    chunks.push(Buffer.from(buf));
                }
                return origWrite.apply(this, arguments);
            };

            res.end = function wrappedEnd(chunk, encoding) {
                if (!captured) {
                    captured = true;
                    res.off('close', onLeaderClose);
                    restoreResponseMethods();

                    const buf = toBufferChunk(chunk, encoding);
                    if (buf && buf.length > 0) {
                        chunks.push(Buffer.from(buf));
                    }

                    const status = Number(res.statusCode) || 200;
                    const contentType = normalizeContentType(res.getHeader('content-type')) ?? writeHeadContentType;
                    const body = chunks.length === 0
                        ? Buffer.alloc(0)
                        : chunks.length === 1
                            ? chunks[0]
                            : Buffer.concat(chunks);
                    const snapshot = { status, contentType, body };
                    const cacheable = isCacheableStatus(status);

                    const result = origEnd.apply(this, arguments);

                    if (store.get(compositeKey) === entry) {
                        if (cacheable) {
                            store.set(compositeKey, {
                                state: 'completed',
                                handle,
                                snapshot,
                                expiresAt: now() + ttlMs,
                            });
                        } else {
                            store.delete(compositeKey);
                        }
                    }

                    settle({
                        kind: cacheable ? 'completed' : 'error_response',
                        snapshot,
                    });
                    return result;
                }

                return origEnd.apply(this, arguments);
            };

            return next();
        }
    }

    idempotencyMiddleware.dispose = () => {
        clearInterval(sweepTimer);
        store.clear();
        activeStores.delete(store);
    };

    return idempotencyMiddleware;
}
