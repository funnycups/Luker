/**
 * Single-flight async coalescer.
 *
 * Ensures at most one execution of `runFn` is active at a time. Triggers arriving
 * while a run is already in flight coalesce into a single trailing re-run after
 * the active run settles (whether it resolved or rejected).
 *
 * @template T
 * @param {() => Promise<T>} runFn
 * @returns {{ trigger: () => Promise<T>, isRunning: () => boolean }}
 */
export function createSingleFlightCoalescer(runFn) {
    /** @type {Promise<T>|null} */
    let activePromise = null;
    /** @type {{ promise: Promise<T>, resolve: (v: T) => void, reject: (e: any) => void }|null} */
    let queued = null;

    function startRun() {
        const current = (async () => await runFn())();
        activePromise = current;

        const onSettled = () => {
            if (activePromise === current) {
                activePromise = null;
            }
            if (queued) {
                const nextDeferred = queued;
                queued = null;
                const nextRun = startRun();
                nextRun.then(nextDeferred.resolve, nextDeferred.reject);
            }
        };

        current.then(onSettled, onSettled);
        return current;
    }

    return {
        trigger() {
            if (!activePromise) {
                return startRun();
            }
            if (!queued) {
                let resolve;
                let reject;
                const promise = new Promise((res, rej) => {
                    resolve = res;
                    reject = rej;
                });
                queued = { promise, resolve, reject };
            }
            return queued.promise;
        },
        isRunning() {
            return activePromise !== null;
        },
    };
}
