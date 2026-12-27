// SPDX-License-Identifier: AGPL-3.0-or-later
//
// First-launch Quick Setup onboarding prompt for Luker Workbench.
// Registers cleanly with `ctx.registerStartupOnboardingPrompt` and lazily loads
// the modal runner only when the prompt actually needs to open.

import { SETTINGS_ONBOARDING_IDS, isOnboardingCompleted } from '../../../lib/settings-onboarding-state.js';
import { detectQuickTier, offTierOf } from '../../../lens-shared/settings-schema/core.js';
import { defaultRegistry } from '../registry.js';

const defaultGetContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

/**
 * Builds the prompt descriptor passed to `ctx.registerStartupOnboardingPrompt`.
 *
 * @param {{
 *   getContext?: () => object | null,
 *   getRegistry?: () => object,
 *   getAppHistory?: () => object | null,
 *   historyStorage?: (() => Storage | object | null) | Storage | object | null,
 *   host?: HTMLElement | null,
 *   win?: Window | any,
 *   onApplied?: (result: object) => void,
 * }} [options]
 */
export function createQuickSetupPrompt({
    getContext = defaultGetContext,
    getRegistry = () => defaultRegistry,
    getAppHistory = null,
    historyStorage = null,
    host = null,
    win = globalThis.window,
    onApplied = null,
} = {}) {
    const id = SETTINGS_ONBOARDING_IDS.WORKBENCH_QUICK_SETUP;

    function shouldPrompt() {
        const ctx = getContext?.();
        if (!ctx) return false;
        if (isOnboardingCompleted(ctx.powerUserSettings, id)) return false;

        const registry = getRegistry?.() || defaultRegistry;
        const quickModules = registry.getSettingsDefs({ withQuickTiers: true });
        if (quickModules.length === 0) return false;

        for (const def of quickModules) {
            if (typeof def.hooks?.wasConfiguredAtStartup === 'function') {
                try {
                    if (def.hooks.wasConfiguredAtStartup() === true) {
                        return false;
                    }
                } catch (err) {
                    console.warn(`[workbench/onboarding] ${def.id}: wasConfiguredAtStartup failed`, err);
                }
            }
            const offTier = offTierOf(def.quickTiers);
            const activeTier = detectQuickTier(def);
            if (activeTier && activeTier !== offTier) {
                return false;
            }
        }
        return true;
    }

    async function run() {
        const ctx = getContext?.();
        const registry = getRegistry?.() || defaultRegistry;
        if (!ctx) return 'skipped';
        const { runQuickSetupPrompt } = await import('./quick-setup-runner.js');
        return runQuickSetupPrompt({
            id,
            ctx,
            registry,
            getAppHistory,
            historyStorage,
            host,
            win,
            onApplied,
        });
    }

    return {
        id,
        shouldPrompt,
        run,
    };
}
