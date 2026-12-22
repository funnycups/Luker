import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { checkPrivateRequestUrl } from '../private-request-filter.js';

const DEFAULT_USER_AGENT = 'git/luker';
// RFC 9110 redirect loop guard — matches standard HTTP client redirect ceilings (e.g. curl/browsers).
const DEFAULT_MAX_REDIRECTS = 10;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 300;

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const RETRYABLE_HTTP_STATUS_CODES = new Set([429, 502, 503, 504]);
const RETRYABLE_ERROR_CODES = new Set([
    'ECONNRESET',
    'ECONNABORTED',
    'ETIMEDOUT',
    'EPIPE',
    'EAI_AGAIN',
    'ERR_SOCKET_CLOSED',
]);

const REPO_WEB_PATH_MARKERS = new Set([
    '-',
    'tree',
    'blob',
    'commit',
    'releases',
    'tags',
    'branches',
    'compare',
    'merge_requests',
]);

/**
 * Collects a Git HTTP request body (Buffer, Uint8Array, array of chunks, or
 * async/sync iterable) into a single Buffer so Content-Length can be set and
 * the payload can be resent intact across redirects and retries.
 * @param {unknown} body
 * @returns {Promise<Buffer | null>}
 */
async function collectRequestBody(body) {
    if (body === undefined || body === null) {
        return null;
    }
    if (Buffer.isBuffer(body)) {
        return body;
    }
    if (body instanceof Uint8Array) {
        return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    }
    if (typeof body === 'string') {
        return Buffer.from(body, 'utf8');
    }

    const chunks = [];
    if (Array.isArray(body)) {
        for (const chunk of body) {
            if (chunk) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
        }
        return Buffer.concat(chunks);
    }

    if (typeof body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of body) {
            if (chunk) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
        }
        return Buffer.concat(chunks);
    }

    if (typeof body[Symbol.iterator] === 'function') {
        for (const chunk of body) {
            if (chunk) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
        }
        return Buffer.concat(chunks);
    }

    return Buffer.from(String(body), 'utf8');
}

/**
 * Wraps a Node Readable (and its underlying IncomingMessage when piped through
 * decompression) into an AsyncIterable that attaches error/close listeners
 * eagerly so mid-stream errors are never dropped or turned into unhandled
 * EventEmitter crashes.
 * @param {import('node:stream').Readable} stream
 * @param {import('node:http').IncomingMessage} rawResponse
 */
function responseStreamToAsyncIterable(stream, rawResponse) {
    /** @type {Buffer[]} */
    const queue = [];
    let ended = false;
    /** @type {Error | null} */
    let storedError = null;
    /** @type {{ resolve: (res: IteratorResult<Buffer>) => void, reject: (err: Error) => void } | null} */
    let waiter = null;

    const fail = (error) => {
        if (ended || storedError) {
            return;
        }
        storedError = error instanceof Error ? error : new Error(String(error));
        if (waiter) {
            const pending = waiter;
            waiter = null;
            pending.reject(storedError);
        }
    };

    const finish = () => {
        if (ended || storedError) {
            return;
        }
        ended = true;
        if (waiter) {
            const pending = waiter;
            waiter = null;
            pending.resolve({ value: undefined, done: true });
        }
    };

    stream.on('data', (chunk) => {
        if (ended || storedError) {
            return;
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (waiter) {
            const pending = waiter;
            waiter = null;
            pending.resolve({ value: buf, done: false });
        } else {
            queue.push(buf);
        }
    });

    stream.on('error', fail);
    stream.on('end', finish);

    if (rawResponse !== stream) {
        rawResponse.on('error', (err) => {
            fail(err);
            stream.destroy(err);
        });
    }

    rawResponse.on('close', () => {
        if (!ended && !storedError && !rawResponse.complete) {
            fail(new Error('Premature close while reading Git HTTP response'));
        }
    });

    return {
        next() {
            if (queue.length > 0) {
                return Promise.resolve({ value: queue.shift(), done: false });
            }
            if (storedError) {
                return Promise.reject(storedError);
            }
            if (ended) {
                return Promise.resolve({ value: undefined, done: true });
            }
            return new Promise((resolve, reject) => {
                waiter = { resolve, reject };
            });
        },
        return() {
            ended = true;
            queue.length = 0;
            stream.destroy();
            if (rawResponse !== stream) {
                rawResponse.destroy();
            }
            return Promise.resolve({ value: undefined, done: true });
        },
        [Symbol.asyncIterator]() {
            return this;
        },
    };
}

/**
 * Wraps an HTTP response with gzip/deflate/brotli decompression when indicated
 * by Content-Encoding.
 * @param {import('node:http').IncomingMessage} res
 * @param {string} method
 * @returns {import('node:stream').Readable}
 */
function maybeDecompressResponse(res, method) {
    if (method === 'HEAD') {
        return res;
    }
    const encoding = String(res.headers['content-encoding'] || '').trim().toLowerCase();
    if (encoding === 'gzip' || encoding === 'x-gzip') {
        return res.pipe(zlib.createGunzip());
    }
    if (encoding === 'deflate') {
        return res.pipe(zlib.createUnzip());
    }
    if (encoding === 'br' && typeof zlib.createBrotliDecompress === 'function') {
        return res.pipe(zlib.createBrotliDecompress());
    }
    return res;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isTransientNetworkError(error) {
    if (!error) {
        return false;
    }
    const code = String(/** @type {any} */ (error).code || /** @type {any} */ (error)?.cause?.code || '').toUpperCase();
    if (RETRYABLE_ERROR_CODES.has(code)) {
        return true;
    }
    const message = String(/** @type {any} */ (error).message || error).toLowerCase();
    return message.includes('socket hang up')
        || message.includes('premature close')
        || message.includes('econnreset')
        || message.includes('econnaborted')
        || message.includes('etimedout');
}

/**
 * @param {number} ms
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Issues a single HTTP(S) request, following redirects while preserving POST
 * method and request body across 301/302/307/308 for Git Smart HTTP endpoints.
 * @param {{
 *   url: string,
 *   method: string,
 *   headers: Record<string, string>,
 *   agent?: import('node:http').Agent,
 *   bodyBuffer: Buffer | null,
 *   maxRedirects: number,
 * }} params
 */
function performRequestWithRedirects({ url, method, headers, agent, bodyBuffer, maxRedirects }) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const done = (err, value) => {
            if (settled) {
                return;
            }
            settled = true;
            if (err) {
                reject(err);
            } else {
                resolve(value);
            }
        };

        const send = async (currentUrl, currentMethod, currentHeaders, currentBody, remainingRedirects) => {
            let parsed;
            try {
                parsed = new URL(currentUrl);
            } catch (err) {
                done(err);
                return;
            }

            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                done(new Error(`Unsupported Git HTTP protocol: ${parsed.protocol}`));
                return;
            }

            try {
                await checkPrivateRequestUrl(parsed);
            } catch (err) {
                done(err);
                return;
            }

            const transport = parsed.protocol === 'https:' ? https : http;
            const requestHeaders = { ...currentHeaders };
            if (currentBody !== null) {
                requestHeaders['content-length'] = String(currentBody.byteLength);
            }

            const reqOptions = {
                method: currentMethod,
                headers: requestHeaders,
                ...(agent !== undefined ? { agent } : {}),
            };

            const req = transport.request(parsed, reqOptions, (res) => {
                const statusCode = res.statusCode || 0;
                const location = res.headers.location;

                if (REDIRECT_STATUS_CODES.has(statusCode) && location) {
                    res.resume();
                    if (remainingRedirects <= 0) {
                        done(new Error(`Too many redirects while fetching ${currentUrl}`));
                        return;
                    }

                    let nextUrl;
                    try {
                        nextUrl = new URL(location, parsed);
                    } catch (err) {
                        done(err);
                        return;
                    }

                    if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
                        done(new Error(`Unsupported redirect protocol: ${nextUrl.protocol}`));
                        return;
                    }

                    const nextHeaders = { ...currentHeaders };
                    delete nextHeaders.host;
                    if (nextUrl.host !== parsed.host || nextUrl.protocol !== parsed.protocol) {
                        delete nextHeaders.authorization;
                        delete nextHeaders.cookie;
                    }

                    let nextMethod = currentMethod;
                    let nextBody = currentBody;
                    if (statusCode === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
                        nextMethod = 'GET';
                        nextBody = null;
                        delete nextHeaders['content-type'];
                        delete nextHeaders['content-length'];
                    }

                    send(nextUrl.href, nextMethod, nextHeaders, nextBody, remainingRedirects - 1);
                    return;
                }

                done(null, {
                    url: parsed.href,
                    method: currentMethod,
                    statusCode,
                    statusMessage: res.statusMessage || '',
                    headers: res.headers,
                    rawResponse: res,
                });
            });

            req.on('error', (err) => done(err));

            if (currentBody !== null) {
                req.end(currentBody);
            } else {
                req.end();
            }
        };

        send(url, method, headers, bodyBuffer, maxRedirects);
    });
}

/**
 * Creates an `isomorphic-git` compatible HTTP client built directly on Node's
 * `node:http`/`node:https` + `node:zlib` modules.
 *
 * Compared to `isomorphic-git/http/node` (`simple-get`), this client:
 * - preserves POST method and body across 301/302/307/308 redirects and returns the final URL;
 * - sends a default `User-Agent` header;
 * - retries transient socket/gateway errors before returning headers;
 * - eagerly attaches stream error/close handlers so broken streams reject instead of hanging.
 *
 * @param {{
 *   userAgent?: string,
 *   maxRedirects?: number,
 *   maxRetries?: number,
 *   retryBaseDelayMs?: number,
 * }} [options]
 */
export function createGitHttpClient(options = {}) {
    const userAgent = options.userAgent || DEFAULT_USER_AGENT;
    const maxRedirects = Number.isInteger(options.maxRedirects) && options.maxRedirects >= 0
        ? options.maxRedirects
        : DEFAULT_MAX_REDIRECTS;
    const maxRetries = Number.isInteger(options.maxRetries) && options.maxRetries >= 0
        ? options.maxRetries
        : DEFAULT_MAX_RETRIES;
    const retryBaseDelayMs = Number.isFinite(options.retryBaseDelayMs) && options.retryBaseDelayMs >= 0
        ? options.retryBaseDelayMs
        : DEFAULT_RETRY_BASE_DELAY_MS;

    return {
        /**
         * @param {{
         *   url: string,
         *   method?: string,
         *   headers?: Record<string, string>,
         *   agent?: import('node:http').Agent,
         *   body?: unknown,
         * }} req
         */
        async request({ url, method = 'GET', headers = {}, agent, body }) {
            const normalizedMethod = String(method || 'GET').toUpperCase();
            /** @type {Record<string, string>} */
            const normalizedHeaders = {
                'accept-encoding': 'gzip, deflate, br',
                'user-agent': userAgent,
            };
            for (const [key, value] of Object.entries(headers || {})) {
                if (value !== undefined) {
                    normalizedHeaders[key.toLowerCase()] = String(value);
                }
            }

            const bodyBuffer = await collectRequestBody(body);
            let lastError;

            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                try {
                    const result = await performRequestWithRedirects({
                        url,
                        method: normalizedMethod,
                        headers: normalizedHeaders,
                        agent,
                        bodyBuffer,
                        maxRedirects,
                    });

                    if (RETRYABLE_HTTP_STATUS_CODES.has(result.statusCode) && attempt < maxRetries) {
                        result.rawResponse.resume();
                        if (retryBaseDelayMs > 0) {
                            await sleep(retryBaseDelayMs * (2 ** attempt));
                        }
                        continue;
                    }

                    const stream = maybeDecompressResponse(result.rawResponse, result.method);
                    return {
                        url: result.url,
                        method: result.method,
                        statusCode: result.statusCode,
                        statusMessage: result.statusMessage,
                        headers: result.headers,
                        body: responseStreamToAsyncIterable(stream, result.rawResponse),
                    };
                } catch (error) {
                    lastError = error;
                    if (!isTransientNetworkError(error) || attempt >= maxRetries) {
                        throw error;
                    }
                    if (retryBaseDelayMs > 0) {
                        await sleep(retryBaseDelayMs * (2 ** attempt));
                    }
                }
            }

            throw lastError;
        },
    };
}

export const gitHttpClient = createGitHttpClient();

/**
 * Normalizes a Git repository URL by removing query/hash fragments, trailing
 * slashes, and web UI subpaths (`/tree/...`, `/blob/...`, etc.) while keeping
 * embedded `http(s)://` prefixes used by Git mirror proxies intact.
 * @param {string} url
 * @returns {string}
 */
export function normalizeRepoUrl(url) {
    const raw = String(url || '').trim();
    const parsed = new URL(raw);

    const embeddedMatch = parsed.pathname.match(/^\/(https?:\/\/.+)$/i);
    if (embeddedMatch) {
        const innerNormalized = normalizeRepoUrl(embeddedMatch[1]);
        return `${parsed.origin}/${innerNormalized}`;
    }

    const normalized = new URL(parsed.toString());
    normalized.search = '';
    normalized.hash = '';

    const segments = normalized.pathname.split('/').filter(Boolean);
    const markerIndex = segments.findIndex(segment => REPO_WEB_PATH_MARKERS.has(segment));
    const keepSegments = markerIndex >= 0 ? segments.slice(0, markerIndex) : segments;
    normalized.pathname = `/${keepSegments.join('/')}`.replace(/\/{2,}/g, '/');
    normalized.pathname = normalized.pathname.replace(/\/+$/, '');

    return normalized.toString();
}

/**
 * Builds candidate remote URLs for Smart HTTP Git operations (raw input,
 * normalized web URL, and `.git`-suffixed form).
 * @param {string} url
 * @returns {string[]}
 */
export function buildCloneUrlCandidates(url) {
    const raw = String(url || '').trim();
    const candidates = [];
    const pushCandidate = (candidate) => {
        if (candidate && !candidates.includes(candidate)) {
            candidates.push(candidate);
        }
    };

    pushCandidate(raw);

    try {
        const normalized = normalizeRepoUrl(raw);
        pushCandidate(normalized);

        if (!normalized.toLowerCase().endsWith('.git')) {
            pushCandidate(`${normalized.replace(/\/+$/, '')}.git`);
        }
    } catch {
        if (raw && !raw.toLowerCase().endsWith('.git')) {
            pushCandidate(`${raw.replace(/\/+$/, '')}.git`);
        }
    }

    return candidates;
}

/**
 * Extracts a 3-digit HTTP status code from an `isomorphic-git` HttpError or
 * similar error object, returning `null` if none is present.
 * @param {unknown} error
 * @returns {number | null}
 */
export function extractHttpStatusCode(error) {
    const raw = /** @type {any} */ (error);
    const candidates = [raw?.data?.statusCode, raw?.statusCode, raw?.code];
    for (const candidate of candidates) {
        const num = Number(candidate);
        if (Number.isInteger(num) && num >= 100 && num <= 599) {
            return num;
        }
    }
    return null;
}

/**
 * Whether a shallow (`depth: 1`) clone failure should retry without `depth`.
 * @param {unknown} error
 * @returns {boolean}
 */
export function shouldRetryWithoutDepth(error) {
    const raw = /** @type {any} */ (error);
    const code = String(raw?.code || raw?.name || '');
    if (code === 'RemoteCapabilityError' || code === 'SmartHttpError') {
        return true;
    }
    const status = extractHttpStatusCode(error);
    if (status === 400 || status === 422 || status === 500) {
        return true;
    }
    const message = String(raw?.message || error || '').toLowerCase();
    return message.includes('422')
        || message.includes('unprocessable entity')
        || message.includes('does not support shallow');
}

/**
 * Whether a remote Git operation failure should try the next URL candidate
 * (for example appending `.git` when a host rejects the bare web URL).
 * @param {unknown} error
 * @returns {boolean}
 */
export function shouldTryNextRemoteCandidate(error) {
    const raw = /** @type {any} */ (error);
    const code = String(raw?.code || raw?.name || '');
    if (code === 'SmartHttpError' || code === 'RemoteCapabilityError') {
        return true;
    }
    const status = extractHttpStatusCode(error);
    if (status === 400 || status === 404 || status === 405 || status === 422) {
        return true;
    }
    const message = String(raw?.message || error || '').toLowerCase();
    return message.includes('422') || message.includes('unprocessable entity');
}
