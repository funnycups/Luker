// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Create a standard `AbortError` compatible with Web Fetch and Node stream checks.
 *
 * @param {unknown} [reason]
 * @returns {Error}
 */
export function createFetchAbortError(reason) {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    // @ts-ignore — standard Node / Fetch abort error properties.
    err.code = 'ABORT_ERR';
    // @ts-ignore
    err.type = 'aborted';
    if (reason !== undefined && /** @type {any} */ (reason)?.name !== 'AbortError') {
        err.cause = reason;
    }
    return err;
}

/**
 * Resolve the effective `AbortSignal` from `(input, init)` fetch arguments.
 *
 * @param {any} input
 * @param {any} init
 * @returns {AbortSignal | null | undefined}
 */
function resolveFetchSignal(input, init) {
    if (init && typeof init === 'object' && 'signal' in init) {
        return init.signal;
    }
    if (input && typeof input === 'object' && 'signal' in input) {
        return input.signal;
    }
    return undefined;
}

/**
 * Wrap an injected fetch function so calls carrying an already-aborted
 * `AbortSignal` reject immediately before invoking the underlying implementation.
 *
 * @template {(...args: any[]) => Promise<any>} T
 * @param {T} fetchImpl
 * @returns {T}
 */
export function guardAbortedFetch(fetchImpl) {
    return /** @type {T} */ ((...args) => {
        const [input, init] = args;
        const signal = resolveFetchSignal(input, init);
        if (signal?.aborted) {
            return Promise.reject(createFetchAbortError(signal.reason));
        }
        return fetchImpl(...args);
    });
}
