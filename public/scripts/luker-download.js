// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

// Native streaming download helper shared across browsers, desktop Electron,
// iOS WKWebView, Android WebView, and HarmonyOS ArkWeb.
//
// Large server-generated files (user backups, chat exports) must never be
// buffered into page RAM via `fetch()` + `Blob` + `URL.createObjectURL()`.
// Instead, authenticated POST endpoints mint a single-use download ticket and
// return a same-origin GET `downloadUrl` carrying `Content-Disposition:
// attachment`. The browser or WebView download pipeline then streams the
// response directly to disk in O(1) page memory while the page observes byte
// progress from the lightweight `statusUrl`.

const DEFAULT_POLL_INTERVAL_MS = 250;

/**
 * @typedef {Object} TriggerNativeDownloadOptions
 * @property {string} url       Same-origin GET download URL.
 * @property {string} fileName  Suggested filename for the saved file.
 * @property {string} mimeType  MIME type for the saved file.
 */

/**
 * @typedef {Object} DownloadFromServerOptions
 * @property {string} [ticketUrl]     Same-origin POST endpoint that mints a one-shot download ticket.
 * @property {string} [url]           Direct same-origin GET download URL (used when `ticketUrl` is omitted).
 * @property {string} [fileName]      Suggested filename fallback when the ticket response omits one.
 * @property {string} mimeType        MIME type for the saved file.
 * @property {string} [method]        HTTP method for direct `url` downloads (must be `'GET'`).
 * @property {Record<string,string>} [headers] Request headers for the ticket POST request.
 * @property {string|null} [body]     Serialized JSON body for the ticket POST request.
 * @property {(progress: { loaded: number, total: number }) => void} [onProgress]
 *           Progress observer driven by server-reported written bytes (`total` is 0 when unknown).
 * @property {AbortSignal|null} [signal] Optional caller-managed abort signal for status polling.
 * @property {number} [pollIntervalMs] Polling cadence for `statusUrl` (defaults to 250ms).
 */

/**
 * @typedef {Object} DownloadFromServerResult
 * @property {'android'|'browser'} via  Which native download path handled the file.
 * @property {string} fileName          Resolved filename handed to the download pipeline.
 * @property {number} size              Bytes written by the server (0 on Android where native SAF takes over).
 */

/**
 * Hands a same-origin GET download URL to the host's native download pipeline.
 *
 * On Android, invokes `LukerAndroid.saveFileFromUrl` directly so WebView does
 * not issue a preliminary GET before handing off to `DownloadListener` (which
 * would consume single-use tickets twice). On every other platform (desktop
 * browsers, Electron, iOS WKWebView, HarmonyOS ArkWeb), triggers an anchor
 * navigation with the `download` attribute so the host streams straight to disk.
 *
 * @param {TriggerNativeDownloadOptions} opts
 * @returns {{ via: 'android'|'browser' }}
 */
export function triggerNativeDownload(opts) {
    const { url, fileName = '', mimeType = 'application/octet-stream' } = opts || {};
    if (!url) {
        throw new Error('triggerNativeDownload: url is required');
    }

    const safeFileName = String(fileName ?? '');
    const bridge = (typeof window !== 'undefined') ? window.LukerAndroid : null;
    if (bridge && typeof bridge.saveFileFromUrl === 'function') {
        bridge.saveFileFromUrl(JSON.stringify({
            url,
            fileName: safeFileName,
            mimeType,
            method: 'GET',
            headers: {},
            body: null,
        }));
        return { via: 'android' };
    }

    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.setAttribute('download', safeFileName);
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    return { via: 'browser' };
}

/**
 * Reads a structured error message from a failed JSON HTTP response.
 * @param {Response} response
 * @returns {Promise<Error>}
 */
async function buildResponseError(response) {
    let serverMessage = '';
    try {
        const data = await response.clone().json();
        if (data && typeof data.error === 'string') {
            serverMessage = data.error;
        }
    } catch {
        // Response is not a JSON envelope; fall through to HTTP status text.
    }
    const err = new Error(serverMessage || `${response.status} ${response.statusText}`);
    err.status = response.status;
    err.serverMessage = serverMessage;
    return err;
}

/**
 * Sleeps for `ms` milliseconds while honoring an optional AbortSignal.
 * @param {number} ms
 * @param {AbortSignal|null|undefined} signal
 * @returns {Promise<void>}
 */
function sleepWithSignal(ms, signal) {
    if (signal?.aborted) {
        return Promise.reject(createAbortError());
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError());
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function createAbortError() {
    const err = new Error('Download status polling was aborted.');
    err.name = 'AbortError';
    err.aborted = true;
    return err;
}

/**
 * Polls the server-side ticket status endpoint until the download stream
 * reaches a terminal state (`done`, `error`, or `aborted`).
 * @param {string} statusUrl
 * @param {{
 *   fileName: string,
 *   onProgress?: ((progress: { loaded: number, total: number }) => void) | null,
 *   signal?: AbortSignal | null,
 *   pollIntervalMs?: number,
 * }} options
 * @returns {Promise<{ fileName: string, size: number }>}
 */
async function waitForTicketCompletion(statusUrl, {
    fileName,
    onProgress = null,
    signal = null,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
}) {
    const interval = Number.isFinite(pollIntervalMs) && pollIntervalMs > 0 ? pollIntervalMs : DEFAULT_POLL_INTERVAL_MS;
    let lastReportedBytes = -1;
    const report = (loaded) => {
        if (typeof onProgress !== 'function') return;
        const safeLoaded = Number.isFinite(loaded) && loaded >= 0 ? loaded : 0;
        if (safeLoaded === lastReportedBytes) return;
        lastReportedBytes = safeLoaded;
        try {
            onProgress({ loaded: safeLoaded, total: 0 });
        } catch {
            // Observer errors must not abort tracking of the active download.
        }
    };

    for (;;) {
        if (signal?.aborted) {
            throw createAbortError();
        }

        const res = await fetch(statusUrl, {
            method: 'GET',
            cache: 'no-store',
            ...(signal ? { signal } : {}),
        });
        if (!res.ok) {
            throw await buildResponseError(res);
        }

        const data = await res.json();
        const bytesWritten = Number(data?.bytesWritten || 0);
        const resolvedName = String(data?.fileName || fileName || '');

        if (data?.status === 'done') {
            report(bytesWritten);
            return { fileName: resolvedName, size: bytesWritten };
        }

        if (data?.status === 'error') {
            throw new Error(String(data.error || 'Download failed.'));
        }

        if (data?.status === 'aborted') {
            const err = new Error('Download was interrupted or cancelled.');
            err.aborted = true;
            throw err;
        }

        if (data?.status === 'streaming') {
            report(bytesWritten);
        }

        await sleepWithSignal(interval, signal);
    }
}

/**
 * Streams a server-produced file directly through the host's native download
 * pipeline without buffering the payload in renderer memory.
 *
 * @param {DownloadFromServerOptions} opts
 * @returns {Promise<DownloadFromServerResult>}
 */
export async function downloadFromServer(opts) {
    const {
        ticketUrl = '',
        url = '',
        fileName = '',
        mimeType,
        method = 'GET',
        headers = {},
        body = null,
        onProgress = null,
        signal = null,
        pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    } = opts || {};

    if (!mimeType || (!ticketUrl && !url)) {
        throw new Error('downloadFromServer: mimeType and ticketUrl (or url) are required');
    }

    if (!ticketUrl) {
        const normalizedMethod = String(method ?? 'GET').trim().toUpperCase() || 'GET';
        if (normalizedMethod !== 'GET' || body !== null) {
            throw new Error(
                `downloadFromServer: direct url downloads only support GET without a request body (got method=${normalizedMethod}); pass ticketUrl to mint a single-use download ticket for POST downloads.`,
            );
        }
        const dispatch = triggerNativeDownload({ url, fileName, mimeType });
        return { via: dispatch.via, fileName, size: 0 };
    }

    if (signal?.aborted) {
        throw createAbortError();
    }

    const ticketResponse = await fetch(ticketUrl, {
        method: 'POST',
        headers,
        body,
        ...(signal ? { signal } : {}),
    });
    if (!ticketResponse.ok) {
        throw await buildResponseError(ticketResponse);
    }

    const ticketData = await ticketResponse.json();
    const downloadUrl = String(ticketData?.downloadUrl || '');
    const statusUrl = String(ticketData?.statusUrl || '');
    const resolvedFileName = String(ticketData?.fileName || fileName || '');
    if (!downloadUrl) {
        throw new Error('Server did not return a download URL.');
    }

    if (signal?.aborted) {
        throw createAbortError();
    }

    const dispatch = triggerNativeDownload({
        url: downloadUrl,
        fileName: resolvedFileName,
        mimeType,
    });

    if (dispatch.via === 'android' || !statusUrl) {
        return { via: dispatch.via, fileName: resolvedFileName, size: 0 };
    }

    const completed = await waitForTicketCompletion(statusUrl, {
        fileName: resolvedFileName,
        onProgress,
        signal,
        pollIntervalMs,
    });
    return {
        via: dispatch.via,
        fileName: completed.fileName || resolvedFileName,
        size: completed.size,
    };
}
