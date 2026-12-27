import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import bodyParser from 'body-parser';
import { ByteBoundedLruMap, estimateHeapBytes } from '../util/byte-budget.js';
import { computeServerMemoryBudgets } from '../util/memory-budget.js';

export const IDEMPOTENCY_HEADER = 'x-idempotency-key';
export const DEFAULT_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

/**
 * Derive the default idempotency response snapshot byte budget from the
 * process's effective memory ceiling.
 * @param {Parameters<typeof computeServerMemoryBudgets>[0]} [options]
 * @returns {number}
 */
export function resolveDefaultIdempotencyMaxBytes(options) {
    return computeServerMemoryBudgets(options).idempotencyBytes;
}

export const DEFAULT_IDEMPOTENCY_MAX_BYTES = resolveDefaultIdempotencyMaxBytes();

// downstream-limit(protocol): matches the authenticated 500mb body-parser limit in `src/server/create-app.js`
const AUTHENTICATED_BODY_LIMIT = '500mb';

const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000;
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,128}$/;

const jsonBodyParser = bodyParser.json({ limit: AUTHENTICATED_BODY_LIMIT });
const urlencodedBodyParser = bodyParser.urlencoded({ extended: true, limit: AUTHENTICATED_BODY_LIMIT });

/** @type {Set<{ inFlight: Map<string, any>, completed: ByteBoundedLruMap }>} */
const activeStores = new Set();

function normalizePath(req) {
    if (req.originalUrl) {
        return String(req.originalUrl);
    }
    if (req.url) {
        return `${req.baseUrl || ''}${req.url}`;
    }
    return `${req.baseUrl || ''}${req.path || ''}`;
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

function extractMimeEssence(contentType) {
    if (typeof contentType !== 'string') {
        return '';
    }
    const semiIndex = contentType.indexOf(';');
    return (semiIndex === -1 ? contentType : contentType.slice(0, semiIndex)).trim().toLowerCase();
}

function hasTransferPayload(req) {
    const te = req.headers?.['transfer-encoding'];
    if (te !== undefined && String(te).trim() !== '') {
        return true;
    }
    const cl = req.headers?.['content-length'];
    if (cl !== undefined && Number(cl) > 0) {
        return true;
    }
    return false;
}

function isPlainEmptyObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || Buffer.isBuffer(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
        return false;
    }
    return Object.keys(value).length === 0;
}

function canonicalJsonSerialize(value) {
    if (value === null || value === undefined) {
        return 'null';
    }
    if (typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        const items = value.map(item => (item === undefined ? 'null' : canonicalJsonSerialize(item)));
        return `[${items.join(',')}]`;
    }
    if (Buffer.isBuffer(value)) {
        return JSON.stringify({ $buf: value.toString('base64') });
    }
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const key of keys) {
        const propVal = value[key];
        if (propVal === undefined) {
            continue;
        }
        parts.push(`${JSON.stringify(key)}:${canonicalJsonSerialize(propVal)}`);
    }
    return `{${parts.join(',')}}`;
}

function runBodyParser(parser, req, res) {
    return new Promise((resolve, reject) => {
        parser(req, res, (err) => {
            if (err) {
                reject(err);
            } else {
                resolve();
            }
        });
    });
}

async function ensureStructuredBodyParsed(req, res) {
    if (req.body !== undefined || req._body === true || typeof req.on !== 'function') {
        return;
    }
    const mime = extractMimeEssence(normalizeContentType(req.headers?.['content-type']));
    if (mime === 'application/json' || (mime.startsWith('application/') && mime.endsWith('+json'))) {
        await runBodyParser(jsonBodyParser, req, res);
    } else if (mime === 'application/x-www-form-urlencoded') {
        await runBodyParser(urlencodedBodyParser, req, res);
    }
}

function computePayloadFingerprint(req) {
    const mime = extractMimeEssence(normalizeContentType(req.headers?.['content-type']));
    if (mime.startsWith('multipart/')) {
        return null;
    }
    const hasPayload = hasTransferPayload(req);
    if (req.body === undefined && !req._body && hasPayload) {
        return null;
    }
    if (!hasPayload && (req.body === undefined || isPlainEmptyObject(req.body))) {
        return crypto.createHash('sha256').update('empty').digest('hex');
    }
    if (Buffer.isBuffer(req.body)) {
        return crypto.createHash('sha256').update('buf:').update(req.body).digest('hex');
    }
    if (typeof req.body === 'string') {
        return crypto.createHash('sha256').update('str:').update(req.body, 'utf8').digest('hex');
    }
    if (req.body !== undefined) {
        return crypto.createHash('sha256').update('json:').update(canonicalJsonSerialize(req.body), 'utf8').digest('hex');
    }
    return crypto.createHash('sha256').update('empty').digest('hex');
}

function isPayloadMismatch(existingHash, incomingHash) {
    return existingHash !== null
        && existingHash !== undefined
        && incomingHash !== null
        && incomingHash !== undefined
        && existingHash !== incomingHash;
}

function sendPayloadMismatch(res) {
    return res.status(422).json({
        code: 'idempotency_key_payload_mismatch',
        error: 'X-Idempotency-Key was already used with a different request payload.',
    });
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

const STREAMING_CONTENT_TYPES = new Set([
    'text/event-stream',
    'application/x-ndjson',
    'application/octet-stream',
    'application/zip',
]);

function isStreamingContentType(contentType) {
    const essence = extractMimeEssence(contentType);
    return STREAMING_CONTENT_TYPES.has(essence);
}

function isCacheableStatus(status) {
    return ((status >= 200 && status < 300) || (status >= 400 && status < 500))
        && status !== 408
        && status !== 409
        && status !== 413
        && status !== 423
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
        for (const [key, entry] of [...store.inFlight.entries()]) {
            if (entry.handle === handle) {
                store.inFlight.delete(key);
            }
        }
        for (const [key, entry] of [...store.completed.entries()]) {
            if (entry.handle === handle) {
                store.completed.delete(key);
            }
        }
    }
}

/**
 * Creates Express middleware that coalesces concurrent duplicate requests and
 * replays cached 2xx/4xx responses keyed by `(handle, method, pathWithQuery, X-Idempotency-Key)`.
 * Requests without `X-Idempotency-Key` pass straight through.
 *
 * @param {{ ttlMs?: number, maxBytes?: number, now?: () => number }} [options]
 * @returns {import('express').RequestHandler & { dispose: () => void }}
 */
export function createIdempotencyMiddleware({
    ttlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
    maxBytes = resolveDefaultIdempotencyMaxBytes(),
    now = () => Date.now(),
} = {}) {
    /** @type {Map<string, any>} */
    const inFlight = new Map();
    const completed = new ByteBoundedLruMap(maxBytes);
    const storeRecord = { inFlight, completed };
    activeStores.add(storeRecord);

    const sweepTimer = setInterval(() => {
        const currentTime = now();
        for (const [key, entry] of [...completed.entries()]) {
            if (currentTime >= entry.expiresAt) {
                completed.delete(key);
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

        try {
            await ensureStructuredBodyParsed(req, res);
        } catch (parseErr) {
            return next(parseErr);
        }

        const payloadHash = computePayloadFingerprint(req);
        const handle = String(req.user?.profile?.handle || '');
        const method = String(req.method || 'GET').toUpperCase();
        const requestPath = normalizePath(req);
        const compositeKey = `${handle}\0${method}\0${requestPath}\0${rawKey}`;

        while (true) {
            const currentTime = now();
            const existingCompleted = completed.peek(compositeKey);

            if (existingCompleted) {
                if (currentTime >= existingCompleted.expiresAt) {
                    completed.delete(compositeKey);
                } else {
                    if (isPayloadMismatch(existingCompleted.payloadHash, payloadHash)) {
                        return sendPayloadMismatch(res);
                    }
                    // Promote entry to MRU on valid replay.
                    completed.get(compositeKey);
                    return sendSnapshot(res, existingCompleted.snapshot);
                }
            }

            const existingFlight = inFlight.get(compositeKey);
            if (existingFlight) {
                if (isPayloadMismatch(existingFlight.payloadHash, payloadHash)) {
                    return sendPayloadMismatch(res);
                }
                let onWaiterClose;
                const closedEarly = new Promise((resolve) => {
                    onWaiterClose = () => resolve({ kind: 'waiter_closed' });
                    res.once('close', onWaiterClose);
                });
                const outcome = await Promise.race([existingFlight.promise, closedEarly]);
                res.off('close', onWaiterClose);

                if (outcome.kind === 'waiter_closed' || res.writableEnded || res.destroyed) {
                    return;
                }
                if (outcome.kind === 'aborted') {
                    continue;
                }
                return sendSnapshot(res, outcome.snapshot);
            }

            let resolveFlight;
            const flightPromise = new Promise((resolve) => {
                resolveFlight = resolve;
            });
            const entry = {
                state: 'in_flight',
                handle,
                payloadHash,
                promise: flightPromise,
            };
            inFlight.set(compositeKey, entry);

            let settled = false;
            const settle = (outcome) => {
                if (settled) return;
                settled = true;
                resolveFlight(outcome);
            };

            const chunks = [];
            let bufferedBytes = 0;
            let uncacheable = false;
            let captured = false;
            let writeHeadContentType = null;
            const origWrite = res.write;
            const origEnd = res.end;
            const origWriteHead = res.writeHead;

            const markUncacheable = () => {
                uncacheable = true;
                chunks.length = 0;
                bufferedBytes = 0;
            };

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
                if (inFlight.get(compositeKey) === entry) {
                    inFlight.delete(compositeKey);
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
                            if (isStreamingContentType(writeHeadContentType)) {
                                markUncacheable();
                            }
                        }
                    }
                }
                return origWriteHead.apply(this, arguments);
            };

            res.write = function wrappedWrite(chunk, encoding) {
                if (!uncacheable) {
                    const headerContentType = normalizeContentType(res.getHeader('content-type')) ?? writeHeadContentType;
                    if (isStreamingContentType(headerContentType)) {
                        markUncacheable();
                    } else {
                        const buf = toBufferChunk(chunk, encoding);
                        if (buf && buf.length > 0) {
                            if (bufferedBytes + buf.length > maxBytes) {
                                markUncacheable();
                            } else {
                                chunks.push(Buffer.from(buf));
                                bufferedBytes += buf.length;
                            }
                        }
                    }
                }
                return origWrite.apply(this, arguments);
            };

            res.end = function wrappedEnd(chunk, encoding) {
                if (!captured) {
                    captured = true;
                    res.off('close', onLeaderClose);
                    restoreResponseMethods();

                    const contentType = normalizeContentType(res.getHeader('content-type')) ?? writeHeadContentType;
                    const poisoned = Boolean(res.locals?.__idempotencyPoisoned || res.errored || req.aborted);
                    if (poisoned || isStreamingContentType(contentType)) {
                        markUncacheable();
                    }
                    if (!uncacheable) {
                        const buf = toBufferChunk(chunk, encoding);
                        if (buf && buf.length > 0) {
                            if (bufferedBytes + buf.length > maxBytes) {
                                markUncacheable();
                            } else {
                                chunks.push(Buffer.from(buf));
                                bufferedBytes += buf.length;
                            }
                        }
                    }

                    const status = Number(res.statusCode) || 200;
                    const body = (!uncacheable && chunks.length > 0)
                        ? (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks))
                        : Buffer.alloc(0);
                    const snapshot = { status, contentType, body };
                    const cacheable = !uncacheable && isCacheableStatus(status);

                    const result = origEnd.apply(this, arguments);

                    if (inFlight.get(compositeKey) === entry) {
                        inFlight.delete(compositeKey);
                        if (cacheable) {
                            const completedEntry = {
                                state: 'completed',
                                handle,
                                payloadHash,
                                snapshot,
                                expiresAt: now() + ttlMs,
                            };
                            const estimatedSize = estimateHeapBytes(compositeKey) + estimateHeapBytes(completedEntry);
                            completed.set(compositeKey, completedEntry, estimatedSize);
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
        inFlight.clear();
        completed.clear();
        activeStores.delete(storeRecord);
    };

    return idempotencyMiddleware;
}
