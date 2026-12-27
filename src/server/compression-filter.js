import compression from 'compression';

const LOOPBACK_ADDRESSES = new Set([
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
]);

/**
 * Returns true when an IP address identifies the local loopback interface.
 * @param {string | undefined | null} address
 * @returns {boolean}
 */
export function isLoopbackAddress(address) {
    if (typeof address !== 'string') {
        return false;
    }
    return LOOPBACK_ADDRESSES.has(address.trim().toLowerCase());
}

/**
 * Returns true when the request arrived directly over loopback without an
 * X-Forwarded-For header from an upstream reverse proxy.
 * @param {{ socket?: { remoteAddress?: string }, connection?: { remoteAddress?: string }, headers?: Record<string, string | string[] | undefined> }} req
 * @returns {boolean}
 */
export function isDirectLoopbackRequest(req) {
    const forwardedFor = req?.headers?.['x-forwarded-for'];
    if (Array.isArray(forwardedFor)) {
        if (forwardedFor.some((value) => typeof value === 'string' && value.trim().length > 0)) {
            return false;
        }
    } else if (typeof forwardedFor === 'string' && forwardedFor.trim().length > 0) {
        return false;
    }

    const remoteAddress = req?.socket?.remoteAddress ?? req?.connection?.remoteAddress;
    return isLoopbackAddress(remoteAddress);
}

/**
 * Returns true when the response carries an immutable cache policy (e.g.
 * hashed frontend bundles under `/_assets/`). Keeping gzip enabled for
 * immutable assets on loopback compresses once on cold load so browser and
 * mobile WebView HTTP disk caches store the ~4x smaller representation and do
 * not evict multi-megabyte bundles on per-entry cache size limits.
 * @param {import('express').Response} res
 * @returns {boolean}
 */
export function isImmutableCacheResponse(res) {
    const cacheControl = String(res.getHeader('Cache-Control') || '').toLowerCase();
    return /\bimmutable\b/.test(cacheControl);
}

/**
 * Express compression filter that skips non-immutable direct loopback traffic
 * and streaming content types where response compression adds CPU overhead
 * without benefit.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {(req: import('express').Request, res: import('express').Response) => boolean} [baseFilter]
 * @returns {boolean}
 */
export function shouldCompressResponse(req, res, baseFilter = compression.filter) {
    const contentType = String(res.getHeader('Content-Type') || '');
    if (contentType.includes('text/event-stream') || contentType.includes('application/x-ndjson')) {
        return false;
    }
    if (isDirectLoopbackRequest(req) && !isImmutableCacheResponse(res)) {
        return false;
    }
    return baseFilter(req, res);
}
