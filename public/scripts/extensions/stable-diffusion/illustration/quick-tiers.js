// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Declarative Workbench Simple-edition adapter (`quickTiers` and
// `wasSdConfiguredAtStartup`) for AI Illustration / Stable Diffusion.
// Drives modern `sd.illustration` settings cleanly without touching
// `wand_visible`, `command_visible`, or any DOM elements.

import { translate } from '../../../i18n.js';

function isObj(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveContext(context) {
    return typeof context === 'function' ? context() : context;
}

function resolveSdRoot(context) {
    const raw = resolveContext(context)?.extensionSettings?.sd;
    return isObj(raw) ? raw : null;
}

function resolveIllustrationRoot(settings, context) {
    const direct = typeof settings === 'function' ? settings() : settings;
    const fromSd = resolveSdRoot(context)?.illustration;
    if (isObj(fromSd)) return fromSd;
    return isObj(direct) ? direct : null;
}

function captureRollbackSnapshot(ill, sd, createdIllOnSd) {
    return {
        createdIllOnSd,
        hadEnabled: Boolean(ill && Object.hasOwn(ill, 'enabled')),
        enabled: ill?.enabled,
        hadAutoGenerate: Boolean(ill && Object.hasOwn(ill, 'autoGenerate')),
        autoGenerate: ill?.autoGenerate,
        hadInteractive: Boolean(sd && Object.hasOwn(sd, 'interactive_mode')),
        interactive_mode: sd?.interactive_mode,
        hadFunctionTool: Boolean(sd && Object.hasOwn(sd, 'function_tool')),
        function_tool: sd?.function_tool,
    };
}

function restoreRollbackSnapshot(ill, sd, snap) {
    if (!snap) return;
    if (snap.createdIllOnSd && isObj(sd)) {
        delete sd.illustration;
    } else if (isObj(ill)) {
        if (snap.hadEnabled) ill.enabled = snap.enabled;
        else delete ill.enabled;
        if (snap.hadAutoGenerate) ill.autoGenerate = snap.autoGenerate;
        else delete ill.autoGenerate;
    }
    if (isObj(sd)) {
        if (snap.hadInteractive) sd.interactive_mode = snap.interactive_mode;
        else delete sd.interactive_mode;
        if (snap.hadFunctionTool) sd.function_tool = snap.function_tool;
        else delete sd.function_tool;
    }
}

async function persistSdSettings(liveCtx, fallbackSave) {
    if (typeof liveCtx?.saveSettings === 'function') {
        const outcome = await liveCtx.saveSettings();
        if (outcome && typeof outcome === 'object' && outcome.ok === false && outcome.status !== 'deferred') {
            throw new Error(String(outcome.error || outcome.message || outcome.status || translate('Failed to save the settings', 'sd_quick_save_failed')));
        }
        return outcome;
    }
    if (typeof fallbackSave === 'function') {
        fallbackSave();
    } else {
        liveCtx?.saveSettingsDebounced?.();
    }
    return undefined;
}

/**
 * Whether the user had already enabled modern AI Illustration or legacy SD
 * auto-generation modes before onboarding ran.
 */
export function wasSdConfiguredAtStartup({ context, settings } = {}) {
    const sd = resolveSdRoot(context);
    const ill = resolveIllustrationRoot(settings, context);
    return Boolean(
        ill?.enabled
        || sd?.interactive_mode
        || sd?.function_tool,
    );
}

/**
 * Builds the `quickTiers` declaration attached to the AI Illustration `SettingsDef`.
 */
export function createIllustrationQuickTiers({
    context,
    settings,
    saveSettings = null,
    onEnabledChange = null,
    onFunctionToolChanged = null,
    onChanged = null,
    currentPreset = null,
} = {}) {
    async function applyFields(store, patch) {
        const liveCtx = resolveContext(context);
        const sd = resolveSdRoot(context);
        let createdIllOnSd = false;
        if (sd && !isObj(sd.illustration) && !Object.hasOwn(settings || {}, 'enabled')) {
            sd.illustration = { enabled: false, autoGenerate: false };
            createdIllOnSd = true;
        }
        const ill = resolveIllustrationRoot(settings, context);
        if (!ill && !sd) {
            throw new Error('Stable Diffusion settings are not initialized.');
        }

        const prevEnabled = Boolean(ill?.enabled);
        const prevFunctionTool = Boolean(sd?.function_tool);
        const snap = captureRollbackSnapshot(ill, sd, createdIllOnSd);

        try {
            if (Object.hasOwn(patch, 'enabled')) {
                const nextEnabled = Boolean(patch.enabled);
                if (typeof store?.set === 'function') {
                    await store.set('enabled', nextEnabled);
                } else if (isObj(ill)) {
                    ill.enabled = nextEnabled;
                    if (nextEnabled !== prevEnabled) {
                        onEnabledChange?.(nextEnabled);
                    }
                }
            }
            if (Object.hasOwn(patch, 'autoGenerate')) {
                const nextAuto = Boolean(patch.autoGenerate);
                if (typeof store?.set === 'function') {
                    await store.set('autoGenerate', nextAuto);
                } else if (isObj(ill)) {
                    ill.autoGenerate = nextAuto;
                }
            }
            if (Object.hasOwn(patch, 'interactive_mode')) {
                const nextInteractive = Boolean(patch.interactive_mode);
                if (typeof store?.set === 'function') {
                    await store.set('sd.interactive_mode', nextInteractive);
                } else if (isObj(sd)) {
                    sd.interactive_mode = nextInteractive;
                }
            }
            if (Object.hasOwn(patch, 'function_tool')) {
                const nextFunctionTool = Boolean(patch.function_tool);
                if (typeof store?.set === 'function') {
                    await store.set('sd.function_tool', nextFunctionTool);
                } else if (isObj(sd)) {
                    const before = Boolean(sd.function_tool);
                    sd.function_tool = nextFunctionTool;
                    if (nextFunctionTool !== before) {
                        onFunctionToolChanged?.(nextFunctionTool);
                    }
                }
            }

            await persistSdSettings(liveCtx, saveSettings);
            onChanged?.();
        } catch (err) {
            const rolledBackFromEnabled = Boolean(ill?.enabled);
            const rolledBackFromFunctionTool = Boolean(sd?.function_tool);
            restoreRollbackSnapshot(ill, sd, snap);
            if (rolledBackFromEnabled !== prevEnabled) {
                onEnabledChange?.(prevEnabled);
            }
            if (rolledBackFromFunctionTool !== prevFunctionTool) {
                onFunctionToolChanged?.(prevFunctionTool);
            }
            onChanged?.();
            throw err;
        }
    }

    function readState(store) {
        const ill = resolveIllustrationRoot(settings, context);
        const sd = resolveSdRoot(context);
        return {
            enabled: Boolean(store ? store.get('enabled') : ill?.enabled),
            autoGenerate: Boolean(store ? store.get('autoGenerate') : ill?.autoGenerate),
            interactiveMode: Boolean(store ? store.get('sd.interactive_mode') : sd?.interactive_mode),
            functionTool: Boolean(store ? store.get('sd.function_tool') : sd?.function_tool),
        };
    }

    return Object.freeze({
        label: () => translate('AI Illustration', 'sd_illustration_title'),
        offTier: 'off',
        help: () => translate('Generate story illustrations automatically or draw on demand in Drawing Studio', 'sd_quick_help'),
        openLabel: () => translate('Open Drawing Studio', 'sd_quick_open_studio'),
        tiers: [
            {
                id: 'off',
                label: () => translate('Off'),
                status: () => translate('Off', 'sd_quick_status_off'),
                apply: (store) => applyFields(store, {
                    enabled: false,
                    autoGenerate: false,
                    interactive_mode: false,
                    function_tool: false,
                }),
            },
            {
                id: 'manual-studio',
                label: () => translate('Manual studio', 'sd_quick_tier_manual_studio'),
                status: () => translate('Manual studio', 'sd_quick_tier_manual_studio'),
                apply: (store) => applyFields(store, {
                    enabled: true,
                    autoGenerate: false,
                }),
            },
            {
                id: 'auto-illustrate',
                label: () => translate('Auto illustrate', 'sd_quick_tier_auto_illustrate'),
                status: () => translate('Auto illustrate', 'sd_quick_tier_auto_illustrate'),
                apply: (store) => applyFields(store, {
                    enabled: true,
                    autoGenerate: true,
                    interactive_mode: false,
                    function_tool: false,
                }),
            },
        ],
        detect(store) {
            const { enabled, autoGenerate, interactiveMode, functionTool } = readState(store);
            if (!enabled) {
                return (interactiveMode || functionTool) ? '' : 'off';
            }
            if (!autoGenerate) {
                return 'manual-studio';
            }
            return (interactiveMode || functionTool) ? '' : 'auto-illustrate';
        },
        describe(store) {
            const { enabled, autoGenerate, interactiveMode, functionTool } = readState(store);
            if (!enabled) {
                return (interactiveMode || functionTool)
                    ? translate('Legacy image mode active', 'sd_quick_status_legacy')
                    : translate('Off', 'sd_quick_status_off');
            }
            const preset = typeof currentPreset === 'function' ? currentPreset() : null;
            const tierText = autoGenerate
                ? translate('Auto illustrate', 'sd_quick_tier_auto_illustrate')
                : translate('Manual studio', 'sd_quick_tier_manual_studio');
            const legacyNote = (autoGenerate && (interactiveMode || functionTool))
                ? translate('Legacy image mode active', 'sd_quick_status_legacy')
                : '';
            return [preset?.name || '', tierText, legacyNote].filter(Boolean).join(' · ');
        },
        needsFunctionCalling(store) {
            const sd = resolveSdRoot(context);
            return Boolean(store ? store.get('sd.function_tool') : sd?.function_tool);
        },
        capture(store) {
            const { enabled, autoGenerate, interactiveMode, functionTool } = readState(store);
            return {
                enabled,
                autoGenerate,
                interactive_mode: interactiveMode,
                function_tool: functionTool,
            };
        },
        restore: (store, patch) => {
            if (!patch || typeof patch !== 'object') return Promise.resolve();
            const normalized = {};
            for (const key of ['enabled', 'autoGenerate', 'interactive_mode', 'function_tool']) {
                if (Object.hasOwn(patch, key)) {
                    normalized[key] = Boolean(patch[key]);
                }
            }
            return applyFields(store, normalized);
        },
        check() {
            if (!resolveSdRoot(context)) {
                return { ok: false, missing: ['sd'] };
            }
            return { ok: true, missing: [] };
        },
        alerts(store) {
            const { enabled, autoGenerate, interactiveMode, functionTool } = readState(store);
            const hasLegacy = interactiveMode || functionTool;
            if (!hasLegacy) return [];

            if (enabled && autoGenerate) {
                return [{
                    id: 'duplicate-legacy-triggers',
                    tone: 'warn',
                    text: () => translate(
                        'Both Auto illustrate and legacy image triggers are enabled, which can cause duplicate image requests.',
                        'sd_quick_alert_duplicate_legacy',
                    ),
                    action: {
                        label: () => translate('Disable legacy triggers', 'sd_quick_action_clear_legacy'),
                        run: () => applyFields(store, {
                            interactive_mode: false,
                            function_tool: false,
                        }),
                    },
                }];
            }

            if (!enabled) {
                return [{
                    id: 'legacy-image-mode',
                    tone: 'warn',
                    text: () => translate(
                        'Legacy image trigger is enabled while AI Illustration is off.',
                        'sd_quick_alert_legacy_only',
                    ),
                    action: {
                        label: () => translate('Switch to Auto illustrate', 'sd_quick_action_switch_auto_illustrate'),
                        run: () => applyFields(store, {
                            enabled: true,
                            autoGenerate: true,
                            interactive_mode: false,
                            function_tool: false,
                        }),
                    },
                }];
            }

            return [];
        },
    });
}
