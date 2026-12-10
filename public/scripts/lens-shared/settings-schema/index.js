// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Entry point for extensions: register a settings declaration with the
// Workbench, and fall back to the native settings UI when that fails.
//
//   import { mountExtensionSettings } from '../../lens-shared/settings-schema/index.js';
//   mountExtensionSettings(SETTINGS_DEF, { host: '#extensions_settings2' });
//
// The Workbench is found only through `getContext().getExtensionApi('workbench')`.

import { renderNativeEntry, renderNativeSettings } from './native.js';
import { getWorkbenchApi } from '../workbench-api.js';

export * from './core.js';
export { renderNativeSettings, renderNativeEntry, openNativeHelp } from './native.js';
export { getWorkbenchApi };

const getCtx = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

/** @type {Map<string, { token: symbol, def: import('./core.js').SettingsDef }>} */
const mountedSettingsDefs = new Map();
const mountedDefsListeners = new Set();

function notifyMountedSettingsDefs() {
    for (const fn of [...mountedDefsListeners]) {
        try {
            fn();
        } catch (err) {
            console.error('[settings-schema] mountedSettingsDefs listener failed', err);
        }
    }
}

/**
 * Subscribes to mount/unmount changes of mounted extension settings declarations.
 * @param {() => void} listener
 * @returns {() => void}
 */
export function subscribeMountedSettingsDefs(listener) {
    if (typeof listener !== 'function') return () => {};
    mountedDefsListeners.add(listener);
    return () => {
        mountedDefsListeners.delete(listener);
    };
}

/**
 * Lists currently mounted extension settings declarations (both Workbench and
 * native fallback modes), optionally filtered by a hook key on `def.hooks`.
 * @param {{ withHook?: string }} [options]
 * @returns {import('./core.js').SettingsDef[]}
 */
export function getMountedSettingsDefs({ withHook = '' } = {}) {
    const out = [];
    for (const { def } of mountedSettingsDefs.values()) {
        if (!def) continue;
        if (withHook && !def?.hooks?.[withHook]) continue;
        out.push(def);
    }
    return out;
}

/**
 * Registers `def` with the Workbench. On success the native drawer keeps one
 * line ("Open in Workbench"); on failure (Workbench disabled, missing,
 * incompatible, or the declaration rejected) the full native settings UI is
 * rendered from the same declaration.
 * @param {import('./core.js').SettingsDef} def
 * @param {{ host?: HTMLElement|string, id?: string, ctx?: object }} [options]
 * @returns {{ mode: 'workbench'|'native'|'none', handle: object|null, view: object|null, refresh: () => void, destroy: () => void }}
 */
export function mountExtensionSettings(def, { host = '#extensions_settings2', id = '', ctx = getCtx() } = {}) {
    const wb = getWorkbenchApi(ctx);
    let handle = null;
    try {
        handle = wb?.registerSettings?.(def) ?? null;
    } catch (err) {
        console.error(`[settings-schema] ${def?.id}: registerSettings threw`, err);
        handle = null;
    }
    const target = typeof host === 'string' ? globalThis.document?.querySelector?.(host) : host;
    let view = null;
    let mode = 'none';
    if (handle) {
        mode = 'workbench';
        if (target) view = renderNativeEntry(def, target, { id, onOpen: () => handle.open() });
    } else if (target) {
        view = renderNativeSettings(def, target, { id });
        if (view) mode = 'native';
    }
    const defId = typeof def?.id === 'string' ? def.id : '';
    const token = mode !== 'none' && defId ? Symbol(defId) : null;
    if (token) {
        mountedSettingsDefs.set(defId, { token, def });
        notifyMountedSettingsDefs();
    }
    return {
        mode,
        handle,
        view,
        refresh() {
            view?.refresh?.();
            handle?.refresh?.();
        },
        destroy() {
            if (token && mountedSettingsDefs.get(defId)?.token === token) {
                mountedSettingsDefs.delete(defId);
                notifyMountedSettingsDefs();
            }
            view?.destroy?.();
            handle?.unregister?.();
        },
    };
}
