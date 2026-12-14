// SPDX-License-Identifier: AGPL-3.0-or-later
//
// First-launch Quick Setup onboarding prompt for Luker Workbench.
// Registers cleanly with `ctx.registerStartupOnboardingPrompt` and renders via
// the shared native choice onboarding modal without mutating settings unless the
// user confirms a scenario setup.

import { SETTINGS_ONBOARDING_IDS, isOnboardingCompleted } from '../../../lib/settings-onboarding-state.js';
import { showChoiceOnboardingModal } from '../../../lens-shared/onboarding-modal.js';
import { detectQuickTier, offTierOf } from '../../../lens-shared/settings-schema/core.js';
import { i18n, i18nFormat } from '../i18n.js';
import { clearFirstRunSimpleDefault, defaultRegistry, markFirstRunSimpleDefault } from '../registry.js';
import {
    SIMPLE_PRESET_BUNDLES,
    DEFAULT_RECOMMENDED_BUNDLE_ID,
    WORKBENCH_MODULES_UNDO_KIND,
    applySimplePresetBundle,
    formatModuleChangeLines,
    orderedChangesForUndo,
} from '../simple-presets.js';
import { createHistory } from './history.js';
import { listQuickModules, revertChanges } from './modules.js';

const defaultGetContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

async function persistRollback(ctx) {
    if (typeof ctx?.saveSettings === 'function') {
        await ctx.saveSettings().catch(() => {});
    } else {
        ctx?.saveSettingsDebounced?.();
    }
}

function prepareFirstRunSimplePin(ctx) {
    const ext = ctx?.extensionSettings && typeof ctx.extensionSettings === 'object'
        ? ctx.extensionSettings
        : null;
    const rawWb = ext ? (ext.workbench ?? ext.luker_workbench) : null;
    const hasExplicitUiMode = rawWb?.uiMode === 'simple' || rawWb?.uiMode === 'advanced';
    const active = Boolean(ext && ctx.wasFirstRunAtBoot?.() === true && !hasExplicitUiMode);
    const hadWbKey = Boolean(ext && Object.hasOwn(ext, 'workbench'));
    const prevWb = hadWbKey ? structuredClone(ext.workbench) : null;
    return {
        active,
        apply() {
            if (!active) return;
            ext.workbench = {
                ...(rawWb && typeof rawWb === 'object' ? structuredClone(rawWb) : {}),
                uiMode: 'simple',
            };
        },
        rollback() {
            if (!active || !ext) return;
            if (!hadWbKey) delete ext.workbench;
            else ext.workbench = prevWb;
        },
    };
}

async function completeQuickSetupOnboarding(ctx, id, { shouldSaveFallback = false } = {}) {
    if (typeof ctx.completeOnboardingPrompt === 'function') {
        await ctx.completeOnboardingPrompt(id);
        return;
    }
    if (!shouldSaveFallback) return;
    if (typeof ctx.saveSettings === 'function') {
        const outcome = await ctx.saveSettings();
        if (outcome && typeof outcome === 'object' && outcome.ok === false && outcome.status !== 'deferred') {
            throw new Error(String(outcome.error || outcome.message || outcome.status || i18n('Failed to save the settings')));
        }
        return;
    }
    ctx.saveSettingsDebounced?.();
}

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
        const quickModules = listQuickModules(registry);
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

    function recordDurableQuickSetupHistory(entry) {
        const liveHistory = typeof getAppHistory === 'function' ? getAppHistory() : null;
        if (liveHistory && typeof liveHistory.record === 'function') {
            liveHistory.record(entry);
            return;
        }
        const resolvedStorage = typeof historyStorage === 'function' ? historyStorage() : historyStorage;
        if (!resolvedStorage) return;
        const tmpHistory = createHistory(resolvedStorage);
        try {
            tmpHistory.record(entry);
        } finally {
            tmpHistory.destroy();
        }
    }

    async function run() {
        const ctx = getContext?.();
        const registry = getRegistry?.() || defaultRegistry;
        if (!ctx) return 'skipped';

        const options = SIMPLE_PRESET_BUNDLES.map(bundle => ({
            value: bundle.id,
            title: i18n(bundle.titleKey),
            description: i18n(bundle.descriptionKey),
            recommended: Boolean(bundle.recommended),
        }));

        let dismissPromise = null;
        const outcome = await showChoiceOnboardingModal({
            title: i18n('Choose a starter setup'),
            intro: i18n('Pick how Workbench configures Memory Graph, Web Search, Illustration, and Orchestration. You can fine-tune or switch back anytime.'),
            iconName: 'gear',
            options,
            initialValue: DEFAULT_RECOMMENDED_BUNDLE_ID,
            confirmLabel: i18n('Confirm'),
            laterLabel: i18n('Configure later'),
            errorTitle: i18n('Failed to apply setup'),
            translate: i18n,
            host,
            win,
            onDismiss: () => {
                const pin = prepareFirstRunSimplePin(ctx);
                markFirstRunSimpleDefault(ctx);
                pin.apply();
                dismissPromise = (async () => {
                    try {
                        await completeQuickSetupOnboarding(ctx, id, { shouldSaveFallback: pin.active });
                        if (pin.active) {
                            clearFirstRunSimpleDefault(ctx);
                            registry?.notify?.();
                        }
                    } catch (err) {
                        pin.rollback();
                        throw err;
                    }
                })();
            },
            onConfirm: async (bundleId) => {
                const applyRes = await applySimplePresetBundle(bundleId, ctx, registry);
                const pin = prepareFirstRunSimplePin(ctx);
                pin.apply();
                try {
                    await completeQuickSetupOnboarding(ctx, id, { shouldSaveFallback: pin.active });
                    clearFirstRunSimpleDefault(ctx);
                } catch (err) {
                    pin.rollback();
                    if (applyRes?.changes?.length) {
                        await revertChanges(ctx, orderedChangesForUndo(applyRes.changes), {
                            force: true,
                            registry,
                        }).catch((rbErr) => {
                            console.error('[workbench/onboarding] Rollback after onboarding completion failure failed:', rbErr);
                        });
                        await persistRollback(ctx);
                        registry?.notify?.();
                    }
                    throw err;
                }

                if (applyRes.changes.length > 0) {
                    recordDurableQuickSetupHistory({
                        ws: 'simple',
                        title: i18nFormat('Quick setup · ${0}', i18n(applyRes.bundle.titleKey)),
                        lines: formatModuleChangeLines(applyRes.changes, registry),
                        from: i18n('Quick Setup'),
                        undoKind: WORKBENCH_MODULES_UNDO_KIND,
                        undoData: {
                            bundleId: applyRes.bundleId,
                            changes: applyRes.changes,
                        },
                    });
                }

                onApplied?.(applyRes);
            },
        });

        if (dismissPromise) {
            try {
                await dismissPromise;
            } catch (err) {
                globalThis.toastr?.error?.(String(err?.message || err), i18n('Workbench'));
                throw err;
            }
        }
        return outcome;
    }

    return {
        id,
        shouldPrompt,
        run,
    };
}
