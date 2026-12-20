/** @type {Promise<void>} */
let queue = Promise.resolve();

/**
 * Serializes in-process `config.yaml` writes in strict FIFO order.
 * Advances the queue on both fulfillment and rejection so a failed write
 * never stalls subsequent operations.
 *
 * @template T
 * @param {() => Promise<T>} fn Async read-modify-write operation to execute exclusively
 * @returns {Promise<T>}
 */
export function withConfigWriteLock(fn) {
    const result = queue.then(fn, fn);
    queue = result.then(() => undefined, () => undefined);
    return result;
}
