/**
 * Create an AbortError compatible with Node, Fetch API, and node-fetch checks.
 * @param {unknown} [reason]
 * @returns {Error}
 */
export function createFetchAbortError(reason) {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    // @ts-ignore — standard Node / node-fetch abort error properties.
    err.code = 'ABORT_ERR';
    // @ts-ignore
    err.type = 'aborted';
    if (reason !== undefined && /** @type {any} */ (reason)?.name !== 'AbortError') {
        err.cause = reason;
    }
    return err;
}

/**
 * Resolve the effective AbortSignal from fetch arguments.
 * @param {any} url
 * @param {any} options
 * @returns {AbortSignal | null | undefined}
 */
function resolveFetchSignal(url, options) {
    if (options && typeof options === 'object' && 'signal' in options) {
        return options.signal;
    }
    if (url && typeof url === 'object' && 'signal' in url) {
        return url.signal;
    }
    return undefined;
}

/**
 * Wrap a fetch implementation so calls with an already-aborted AbortSignal
 * reject immediately before entering node-fetch.
 *
 * In node-fetch@3.3.2, non-Stream bodies (string, Buffer, URLSearchParams,
 * Blob, FormData, etc.) are wrapped in Stream.Readable without an 'error'
 * listener until writeToStream() runs. When signal.aborted is already true on
 * entry, node-fetch destroys that stream immediately, emitting an unhandled
 * 'error' event that crashes the process with uncaughtException.
 *
 * @template {(...args: any[]) => Promise<any>} T
 * @param {T} fetchImpl
 * @returns {T}
 */
export function guardAbortedFetch(fetchImpl) {
    return /** @type {T} */ ((...args) => {
        const [url, options] = args;
        const signal = resolveFetchSignal(url, options);
        if (signal?.aborted) {
            return Promise.reject(createFetchAbortError(signal.reason));
        }
        return fetchImpl(...args);
    });
}
