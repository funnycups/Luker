// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Activity lease through Luker.getContext().activityGuard (unload / chat-switch
// guard while a Workbench request runs). Runs `fn` directly when the host has
// no activity guard.

/**
 * @template T
 * @param {object} options Lease options (`source`, `label`, `scope`, `onCancel`, ...).
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withActivityLease(options, fn) {
    const run = globalThis.Luker?.getContext?.()?.activityGuard?.run;
    if (typeof run === 'function') return run(options, fn);
    return fn();
}
