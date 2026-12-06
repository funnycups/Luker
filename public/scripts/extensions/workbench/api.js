// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Workbench public API (apiVersion 1). Published with
// `registerExtensionApi('workbench', api)` from the extension's `activate`
// hook; other extensions reach it only through
// `getContext().getExtensionApi('workbench')`. Frozen: new members may be
// added in later versions, existing ones keep their behaviour.

import { SETTINGS_API_VERSION } from '../../lens-shared/settings-schema/core.js';
import { renderCustomPackSection } from './presets/preset-pack-modal.js';
import { PRESET_PACKS_CHANGED_EVENT, setActiveCustomPackId } from './presets/preset-pack.js';

/** Version of the Workbench public API. */
export const WORKBENCH_API_VERSION = 1;

function readAiAssignment(role) {
    const ai = globalThis.Luker?.getContext?.()?.extensionSettings?.workbench?.ai;
    const own = ai && typeof ai === 'object' ? ai[String(role || '')] : null;
    const shared = ai && typeof ai === 'object' ? ai.default : null;
    return {
        connection: String(own?.connection || '').trim(),
        preset: String(own?.preset || '').trim(),
        defaultConnection: String(shared?.connection || '').trim(),
        defaultPreset: String(shared?.preset || '').trim(),
    };
}

/**
 * Builds the public API object over a Workbench registry.
 * @param {ReturnType<import('./registry.js').createWorkbenchRegistry>} registry
 * @returns {Readonly<object>}
 */
export function createWorkbenchApi(registry) {
    return Object.freeze({
        apiVersion: WORKBENCH_API_VERSION,
        settingsApiVersion: SETTINGS_API_VERSION,

        /**
         * Registers an extension settings declaration.
         * @param {import('../../lens-shared/settings-schema/core.js').SettingsDef} def
         * @returns {{ id: string, unregister: () => void, refresh: () => void, open: (opts?: object) => Promise<any> } | null}
         *   A handle, or `null` when the declaration is rejected (never throws).
         */
        registerSettings: (def) => registry.registerSettings(def),
        /** Registered declarations, sorted by `order`. */
        getSettingsDefs: (opts) => registry.getSettingsDefs(opts),
        /** One registered declaration by id, or `null`. */
        getSettingsDef: (id) => registry.getSettingsDef(id),

        registerWorkspace: (def) => registry.registerWorkspace(def),
        registerIterateTarget: (def) => registry.registerIterateTarget(def),
        registerAskProvider: (def) => registry.registerAskProvider(def),
        registerSuggestRuleProvider: (def) => registry.registerSuggestRuleProvider(def),
        getWorkspaces: (opts) => registry.getWorkspaces(opts),
        getIterateTargets: (opts) => registry.getIterateTargets(opts),
        getAskProviders: (opts) => registry.getAskProviders(opts),
        getSuggestRuleProviders: (opts) => registry.getSuggestRuleProviders(opts),

        /** Opens the Workbench (`{ page, ws, subview, settings, chrome, ... }`). */
        open: (opts) => registry.open(opts),
        /** Subscribes to registry and settings changes; returns an unsubscribe function. */
        subscribe: (fn) => registry.subscribe(fn),
        /** Asks the Workbench to re-read everything it shows. */
        notify: () => registry.notify(),

        /** `'simple'` or `'advanced'`. */
        getUiMode: () => registry.getUiMode(),
        setUiMode: (mode) => registry.setUiMode(mode),
        onUiModeChange: (fn) => registry.onUiModeChange(fn),
        /** `'topbar'`, `'pill'` or `'menu'`. */
        getEntryMode: () => registry.getEntryMode(),
        setEntryMode: (mode) => registry.setEntryMode(mode),

        /**
         * The AI connection / preset the user assigned to a Workbench role
         * (`'memory'`, `'orch'`, `'sd'`, …) plus the shared default.
         * @param {string} role
         * @returns {{ connection: string, preset: string, defaultConnection: string, defaultPreset: string }}
         */
        getAiAssignment: (role) => readAiAssignment(role),

        /** Saved "feature preset" packs shown inside extension workspaces. */
        presetPacks: Object.freeze({
            CHANGED_EVENT: PRESET_PACKS_CHANGED_EVENT,
            renderCustomSection: (opts) => renderCustomPackSection({ registry, ...opts }),
            clearActive: (kind, ctx = null) => setActiveCustomPackId(ctx || globalThis.Luker?.getContext?.(), kind, ''),
        }),
    });
}
