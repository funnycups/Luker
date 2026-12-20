// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Extensible simulation-review renderer registry. Plugins and built-in
// renderers register by `kind` so `popup.js` never hardcodes plugin names.

const simulationRenderers = new Map();

/**
 * Registers a simulation-review renderer for `kind`.
 *
 * @param {string} kind
 * @param {(payload: any, i18n: (key: string, fallback?: string) => string) => HTMLElement} renderFn
 * @param {{ title?: string | ((i18n: (key: string, fallback?: string) => string) => string) }} [options]
 * @returns {() => void} Unregister callback.
 */
export function registerSimulationRenderer(kind, renderFn, options = {}) {
    const key = String(kind || '').trim();
    if (!key) {
        throw new Error('registerSimulationRenderer: kind must be a non-empty string');
    }
    if (typeof renderFn !== 'function') {
        throw new Error(`registerSimulationRenderer("${key}"): renderFn must be a function`);
    }
    const entry = Object.freeze({
        kind: key,
        render: renderFn,
        title: options?.title ?? null,
    });
    simulationRenderers.set(key, entry);
    return () => {
        if (simulationRenderers.get(key) === entry) {
            simulationRenderers.delete(key);
        }
    };
}

export function unregisterSimulationRenderer(kind) {
    const key = String(kind || '').trim();
    if (!key) return false;
    return simulationRenderers.delete(key);
}

export function getSimulationRenderer(kind) {
    const key = String(kind || '').trim();
    if (!key) return null;
    return simulationRenderers.get(key) || null;
}

export function hasSimulationRenderer(kind) {
    return getSimulationRenderer(kind) !== null;
}
