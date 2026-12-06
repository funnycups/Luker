// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one way extensions reach the Workbench: its public API published with
// `registerExtensionApi('workbench', api)`. Returns null when the Workbench
// extension is disabled, missing or older than `minApiVersion`.

const defaultContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

/**
 * @param {object} [ctx] Luker context (defaults to the live one).
 * @param {number} [minApiVersion]
 * @returns {object | null}
 */
export function getWorkbenchApi(ctx = null, minApiVersion = 1) {
    let api = null;
    try {
        api = (ctx || defaultContext())?.getExtensionApi?.('workbench') ?? null;
    } catch {
        api = null;
    }
    if (!api || typeof api !== 'object') return null;
    return Number(api.apiVersion) >= minApiVersion ? api : null;
}
