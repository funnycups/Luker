// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Lazy-loaded runner for Workbench's first-launch Quick Setup onboarding modal.

import { showChoiceOnboardingModal } from '../../../lens-shared/onboarding-modal.js';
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
import { revertChanges } from './modules.js';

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

function recordDurableQuickSetupHistory({ entry, getAppHistory, historyStorage }) {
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

export async function runQuickSetupPrompt({
    id,
    ctx,
    registry = defaultRegistry,
    getAppHistory = null,
    historyStorage = null,
    host = null,
    win = globalThis.window,
    onApplied = null,
}) {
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

            const bundleTitle = applyRes?.bundle?.titleKey ? i18n(applyRes.bundle.titleKey) : '';
            if (applyRes.changes.length > 0) {
                recordDurableQuickSetupHistory({
                    entry: {
                        ws: 'simple',
                        title: i18nFormat('Quick setup · ${0}', bundleTitle),
                        lines: formatModuleChangeLines(applyRes.changes, registry),
                        from: i18n('Quick Setup'),
                        undoKind: WORKBENCH_MODULES_UNDO_KIND,
                        undoData: {
                            bundleId: applyRes.bundleId,
                            changes: applyRes.changes,
                        },
                    },
                    getAppHistory,
                    historyStorage,
                });
            }

            onApplied?.({ ...applyRes, bundleTitle });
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
