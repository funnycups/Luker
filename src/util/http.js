import { Readable } from 'node:stream';

import mime from 'mime-types';

import { tryParse } from './primitives.js';

/**
 * Pipe a fetch() response to an Express.js Response, including status code.
 * @param {Response} from The Fetch API response to pipe from.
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
        const bodyStream = from.body instanceof Readable
            ? from.body
            : Readable.fromWeb(/** @type {import('node:stream/web').ReadableStream} */ (from.body));

        const onDownstreamClose = () => {
            if (!to.writableFinished) {
                bodyStream.destroy();
            }
        };
        const cleanupCloseListener = () => {
            to.off('close', onDownstreamClose);
        };

        to.on('close', onDownstreamClose);
        bodyStream.pipe(to);

        bodyStream.on('end', function () {
            cleanupCloseListener();
            console.info('Streaming request finished');
            to.end();
        });

        bodyStream.on('error', function (error) {
            cleanupCloseListener();
            console.warn('Streaming request failed:', error?.message);
            if (!to.headersSent) {
                to.statusCode = 502;
                to.end();
            } else {
                to.destroy(error instanceof Error ? error : new Error(String(error)));
            }
        });
    } else {
        to.end();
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
