// SPDX-License-Identifier: AGPL-3.0-or-later
import { defaultRegistry } from '../public/scripts/extensions/workbench/registry.js';

const stubHandles = new Map();

/**
 * Registers a minimal settings declaration (the part the Workbench reads through
 * `readPluginSetting`: `store.get`) for an extension whose settings live in a plain object.
 */
export function registerSettingsStub(id, root, registry = defaultRegistry) {
    stubHandles.get(id)?.unregister();
    const handle = registry.registerSettings({
        apiVersion: 1,
        id,
        title: id,
        store: {
            get: (path) => root()?.[path],
            set: (path, value) => { const r = root(); if (r) r[path] = value; },
        },
        groups: [],
    });
    if (handle) stubHandles.set(id, handle);
    return handle;
}
