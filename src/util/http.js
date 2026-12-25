import http2 from 'node:http2';
import { Readable } from 'node:stream';

import mime from 'mime-types';

import { isFirefox } from '../express-common.js';
import { tryParse } from './primitives.js';

/**
 * Pipe a fetch() response to an Express.js Response, including status code.
 * @param {import('node-fetch').Response} from The Fetch API response to pipe from.
 * @param {import('express').Response} to The Express response to pipe to.
 * @param {object} [options] Options
 * @param {boolean} [options.jsonErrorResponse] Return JSON error payload with HTTP 500 when upstream fails
 * @param {(text: string) => string} [options.transformErrorText] Applied to the body of a failed response before it is
 * logged and before it is sent on, for example to remove a credential the upstream echoed back.
 * @returns {Promise<void>}
 */
export async function forwardFetchResponse(from, to, options = {}) {
    const { transformErrorText } = options;
    let statusCode = from.status;
    let statusText = from.statusText;

    if (!from.ok) {
        if (options.jsonErrorResponse && !to.headersSent) {
            const rawErrorText = await from.text().catch(() => '');
            const errorText = transformErrorText ? transformErrorText(rawErrorText) : rawErrorText;
            console.warn(`Streaming request failed with status ${statusCode} ${statusText}${errorText ? ` ${errorText}` : ''}`);
            const errorJson = tryParse(errorText) ?? { error: true };
            return to.status(500).send(errorJson);
        }
        console.warn(`Streaming request failed with status ${statusCode} ${statusText}`);
    }

    // Avoid sending 401 responses as they reset the client Basic auth.
    // This can produce an interesting artifact as "400 Unauthorized", but it's not out of spec.
    // https://www.rfc-editor.org/rfc/rfc9110.html#name-overview-of-status-codes
    // "The reason phrases listed here are only recommendations -- they can be replaced by local
    //  equivalents or left out altogether without affecting the protocol."
    if (statusCode === 401) {
        statusCode = 400;
    }

    to.statusCode = statusCode;
    to.statusMessage = statusText;

    if (!from.ok) {
        try {
            const responseText = await from.text();
            const errorText = transformErrorText ? transformErrorText(responseText) : responseText;
            const detail = errorText || 'Unknown error occurred';

            console.warn(`Streaming request failed with status ${from.status} ${statusText}: ${detail}`);
            to.end(errorText, 'utf-8');
        } catch {
            console.warn(`Streaming request failed with status ${from.status} ${statusText}: Unknown error occurred`);
            to.end();
        }

        return;
    }

    if (from.body && to.socket) {
        from.body.pipe(to);

        to.socket.on('close', function () {
            if (from.body instanceof Readable) from.body.destroy(); // Close the remote stream

            to.end(); // End the Express response
        });

        from.body.on('end', function () {
            console.info('Streaming request finished');
            to.end();
        });

        from.body.on('error', function (error) {
            console.warn('Streaming request failed:', error?.message);
            to.end();
        });
    } else {
        to.end();
    }
}

/**
 * Makes an HTTP/2 request to the specified endpoint.
 *
 * @deprecated Use `node-fetch` if possible.
 * @param {string} endpoint URL to make the request to
 * @param {string} method HTTP method to use
 * @param {string} body Request body
 * @param {object} headers Request headers
 * @returns {Promise<string>} Response body
 */
export function makeHttp2Request(endpoint, method, body, headers) {
    return new Promise((resolve, reject) => {
        try {
            const url = new URL(endpoint);
            const client = http2.connect(url.origin);

            const req = client.request({
                ':method': method,
                ':path': url.pathname,
                ...headers,
            });
            req.setEncoding('utf8');

            req.on('response', (headers) => {
                const status = Number(headers[':status']);

                if (status < 200 || status >= 300) {
                    reject(new Error(`Request failed with status ${status}`));
                }

                let data = '';

                req.on('data', (chunk) => {
                    data += chunk;
                });

                req.on('end', () => {
                    console.debug(data);
                    resolve(data);
                });
            });

            req.on('error', (err) => {
                reject(err);
            });

            if (body) {
                req.write(body);
            }

            req.end();
        } catch (e) {
            reject(e);
        }
    });
}

/**
 * If the file is an image, and the request's user agent matches Firefox, then the response's headers are set to invalidate the cache.
 * Without this, Firefox ignores updated images even after a refresh.
 * https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control
 * @param {string} file File path
 * @param {import('express').Request} request Request object
 * @param {import('express').Response} response Response object
 */
export function invalidateFirefoxCache(file, request, response) {
    const mimeType = isFirefox(request) && mime.lookup(file);
    if (mimeType && mimeType.startsWith('image/')) {
        response.setHeader('Cache-Control', 'must-understand, no-store');
    }
}

/** Types that a browser opens as a document of its own, with scripts. */
const DOCUMENT_MIME_TYPES = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/xml', 'application/xml']);

/**
 * Sets the response headers for a file from a user's data folder.
 * Files are served as the type their name says. A document among them runs as an origin of its own,
 * both when opened directly and inside a frame. Displaying one as an image is not affected.
 * @param {string} file File path
 * @param {import('express').Response} response Response object
 */
export function setUserFileHeaders(file, response) {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (DOCUMENT_MIME_TYPES.has(mime.lookup(file) || '')) {
        response.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads');
    }
}
