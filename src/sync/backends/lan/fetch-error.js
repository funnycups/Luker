/**
 * Short label for a failed outbound fetch. `fetch` wraps the socket error
 * in `error.cause`; for a hostname resolving to several addresses it is
 * an AggregateError whose `.errors` carry the per-address codes. The code
 * tells a wrong address or port (`ECONNREFUSED`) apart from a firewall or
 * route problem (`ETIMEDOUT`, `ENETUNREACH`), which `fetch failed` does
 * not.
 *
 * @param {unknown} error Error thrown by `fetch`
 * @returns {string}
 */
export function describeFetchFailure(error) {
    const cause = /** @type {{ code?: string, message?: string, errors?: Array<{ code?: string }> }} */ (/** @type {any} */ (error)?.cause);
    const code = cause?.code || /** @type {any} */ (error)?.code
        || (Array.isArray(cause?.errors) ? cause.errors.map(entry => entry?.code).find(Boolean) : '');
    if (code) return String(code);
    if (cause?.message) return String(cause.message);
    return String(/** @type {any} */ (error)?.message || error || 'fetch failed');
}

/**
 * Sync failure code for a non-OK answer of the other device.
 *
 * @param {number} status
 * @param {any} body
 * @returns {string}
 */
export function peerErrorCode(status, body) {
    if (status === 401 && body?.code === 'PAIR_CODE_EXPIRED') return 'PAIR_CODE_EXPIRED';
    if (status === 401 && body?.code === 'PAIR_CODE_LOCKED') return 'PAIR_CODE_LOCKED';
    if (status === 401) return 'PEER_AUTH_FAILED';
    if (status === 403) return typeof body?.code === 'string' && body.code ? body.code : 'PEER_FORBIDDEN';
    if (status === 404 && body?.code === 'PEER_FORGOTTEN') return 'PEER_FORGOTTEN';
    if (status === 412) return body?.code || 'HANDLE_MISMATCH';
    if (status === 426) return 'PEER_PROTOCOL_OUTDATED';
    return typeof body?.code === 'string' && body.code ? body.code : 'PEER_ERROR';
}
