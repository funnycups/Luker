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
    return {
        mode,
        handle,
        view,
        refresh() {
            view?.refresh?.();
            handle?.refresh?.();
        },
        destroy() {
            view?.destroy?.();
            handle?.unregister?.();
        },
    };
}
