// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Live page JavaScript evaluator for `wb_app_evaluate`.
 *
 * Executes caller-supplied code inside an `AsyncFunction` with access to page
 * globals (`window`, `document`, `Luker`), invalidates prior snapshot refs,
 * and enforces strict JSON-serializable return values without silent fallback.
 */

import { invalidateSnapshotRefs } from './snapshot.js';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/**
 * Evaluates an async JS function body in the active browser page context.
 *
 * @param {{ code: string }} params
 * @param {{ signal?: AbortSignal | null }} [options]
 * @returns {Promise<{ ok: boolean, result?: any, code?: string, error?: string }>}
 */
export async function evaluateInApp({ code } = {}, { signal = null } = {}) {
    if (signal?.aborted) {
        return { ok: false, code: 'aborted', error: 'Evaluation cancelled.' };
    }

    const source = typeof code === 'string' ? code : '';
    if (!source.trim()) {
        return { ok: false, code: 'invalid_args', error: 'app_evaluate requires a non-empty JavaScript code string.' };
    }

    let fn;
    try {
        fn = new AsyncFunction('signal', source);
    } catch (err) {
        return {
            ok: false,
            code: 'syntax_error',
            error: err instanceof Error ? err.message : String(err),
        };
    }

    let rawResult;
    try {
        rawResult = await fn(signal);
    } catch (err) {
        invalidateSnapshotRefs();
        return {
            ok: false,
            code: signal?.aborted ? 'aborted' : 'eval_error',
            error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        };
    }

    // Any arbitrary page code may mutate the DOM, invalidating prior snapshot refs.
    invalidateSnapshotRefs();

    if (rawResult === undefined) {
        return { ok: true, result: null };
    }

    if (typeof rawResult === 'function' || typeof rawResult === 'symbol') {
        return {
            ok: false,
            code: 'non_serializable',
            error: `app_evaluate returned a non-JSON value (${typeof rawResult}). Return a JSON-serializable value.`,
        };
    }

    try {
        const serialized = JSON.stringify(rawResult);
        if (serialized === undefined) {
            return {
                ok: false,
                code: 'non_serializable',
                error: 'app_evaluate result could not be serialized to JSON.',
            };
        }
        return { ok: true, result: JSON.parse(serialized) };
    } catch (err) {
        return {
            ok: false,
            code: 'non_serializable',
            error: `app_evaluate result is not JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
        };
    }
}
