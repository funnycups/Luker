// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure state, environment-detection, and durable rollback helpers for
// Luker's independent settings onboarding prompts.

export const NOTIFICATION_PERMISSION_STORAGE_KEY = 'luker.onboarding.notificationPermission';

const MOBILE_KEEP_ALIVE_PREFIX = 'mobile_keep_alive:';

export const SETTINGS_ONBOARDING_IDS = Object.freeze({
    MESSAGE_NOTIFICATION: 'message_notification',
    MOBILE_KEEP_ALIVE_PREFIX,
    mobileKeepAliveId(platform) {
        return `${MOBILE_KEEP_ALIVE_PREFIX}${String(platform || '').trim().toLowerCase()}`;
    },
    ALL_V1_IDS: Object.freeze([
        'message_notification',
        'mobile_keep_alive:android',
        'mobile_keep_alive:ios',
        'mobile_keep_alive:harmony',
        'mobile_keep_alive:web',
    ]),
});

/**
 * Normalizes `power_user.luker_onboarding_completed` into deduplicated non-empty strings.
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeOnboardingCompleted(value) {
    if (!Array.isArray(value)) {
        return [];
    }
    const seen = new Set();
    const result = [];
    for (const item of value) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        result.push(trimmed);
    }
    return result;
}

/**
 * Returns whether an onboarding prompt ID has been completed on this account.
 * @param {Record<string, any> | null | undefined} powerUser
 * @param {string} id
 * @returns {boolean}
 */
export function isOnboardingCompleted(powerUser, id) {
    const trimmed = typeof id === 'string' ? id.trim() : '';
    if (!trimmed || !powerUser) return false;
    return normalizeOnboardingCompleted(powerUser.luker_onboarding_completed).includes(trimmed);
}

/**
 * Records an onboarding prompt ID in `powerUser.luker_onboarding_completed`.
 * @param {Record<string, any>} powerUser
 * @param {string} id
 * @returns {boolean} True when newly added, false when already present or invalid
 */
export function markOnboardingCompleted(powerUser, id) {
    const trimmed = typeof id === 'string' ? id.trim() : '';
    if (!trimmed || !powerUser) return false;
    const normalized = normalizeOnboardingCompleted(powerUser.luker_onboarding_completed);
    if (normalized.includes(trimmed)) {
        powerUser.luker_onboarding_completed = normalized;
        return false;
    }
    powerUser.luker_onboarding_completed = [...normalized, trimmed];
    return true;
}

/**
 * Resolves notification capabilities for the current runtime window.
 * @param {Window | any} [win]
 * @returns {{
 *   supported: boolean,
 *   kind: 'ios' | 'android' | 'browser' | 'unsupported',
 *   browserPermission: 'default' | 'granted' | 'denied' | null,
 * }}
 */
export function getNotificationEnvironment(win = globalThis.window) {
    if (
        win
        && typeof win.LukerIOS === 'object'
        && win.LukerIOS !== null
        && typeof win.LukerIOS.notifyMessageFinished === 'function'
    ) {
        return {
            supported: true,
            kind: 'ios',
            browserPermission: null,
        };
    }

    if (
        win
        && typeof win.LukerAndroid === 'object'
        && win.LukerAndroid !== null
        && typeof win.LukerAndroid.notifyMessageFinished === 'function'
    ) {
        return {
            supported: true,
            kind: 'android',
            browserPermission: null,
        };
    }

    if (win && typeof win.LukerHarmony === 'object' && win.LukerHarmony !== null) {
        return {
            supported: false,
            kind: 'unsupported',
            browserPermission: null,
        };
    }

    if (win && typeof win.Notification === 'function' && win.isSecureContext !== false) {
        const perm = win.Notification.permission;
        const browserPermission = perm === 'granted' || perm === 'denied' || perm === 'default'
            ? perm
            : 'default';
        return {
            supported: true,
            kind: 'browser',
            browserPermission,
        };
    }

    return {
        supported: false,
        kind: 'unsupported',
        browserPermission: null,
    };
}

/**
 * Applies a `power_user` mutation and persists it directly via `saveSettings`.
 * Awaits rollback and re-syncs UI if persistence fails before the server acknowledges the write.
 * @param {{
 *   powerUser?: Record<string, any>,
 *   mutate: () => void,
 *   beforeSave?: (() => Promise<void> | void) | null,
 *   rollback: () => Promise<void> | void,
 *   syncUi?: (() => void) | null,
 *   saveSettings: (loopCounter: number, options: object) => Promise<any>,
 * }} params
 * @returns {Promise<void>}
 */
export async function persistPowerUserMutation({
    mutate,
    beforeSave = null,
    rollback,
    syncUi = null,
    saveSettings,
}) {
    let persisted = false;
    mutate();
    try {
        if (typeof beforeSave === 'function') {
            await beforeSave();
        }
        syncUi?.();
        const outcome = await saveSettings(0, {
            directSave: true,
            onSaved: () => {
                persisted = true;
            },
        });
        if (!outcome?.ok && outcome?.status !== 'deferred') {
            const reason = outcome?.error || outcome?.message || outcome?.status || 'Save failed';
            throw new Error(String(reason));
        }
    } catch (error) {
        if (!persisted) {
            await rollback();
            syncUi?.();
            throw error;
        }
        console.error('[settings-onboarding] Post-save settings listener failed:', error);
    }
}

/**
 * Pure controller factory for notification and mobile keep-alive preference updates.
 * Shared by User Settings UI handlers (debounced) and onboarding modals (direct with rollback).
 * @param {{
 *   getPowerUser: () => Record<string, any>,
 *   normalizeMessageNotificationDetailMode: (value: any) => string,
 *   syncMessageNotificationUi: () => void,
 *   syncMobileKeepAliveUiControls: () => void,
 *   cancelScopedKeepAliveDeactivateTimer: () => void,
 *   setKeepAliveMode: (mode: string) => Promise<any>,
 *   setPipPrimingEnabled: (enabled: boolean) => void,
 *   releasePipKeepAlive: () => void,
 *   saveSettings: (loopCounter: number, options: object) => Promise<any>,
 *   saveSettingsDebounced: () => void,
 *   notifyWarning?: ((message: string) => void) | null,
 *   translate?: ((key: string) => string) | null,
 * }} deps
 */
export function createSettingsPreferenceAppliers({
    getPowerUser,
    normalizeMessageNotificationDetailMode,
    syncMessageNotificationUi,
    syncMobileKeepAliveUiControls,
    cancelScopedKeepAliveDeactivateTimer,
    setKeepAliveMode,
    setPipPrimingEnabled,
    releasePipKeepAlive,
    saveSettings,
    saveSettingsDebounced,
    notifyWarning = null,
    translate = null,
}) {
    const tr = typeof translate === 'function' ? translate : (key) => String(key ?? '');

    async function applyMessageNotificationPreference({
        enabled,
        detailMode = undefined,
        markCompleted = true,
        persistMode = 'direct',
    }) {
        const powerUser = getPowerUser();
        const prevEnabled = !!powerUser.message_complete_notification;
        const prevDetailMode = powerUser.message_complete_notification_detail_mode;
        const prevCompleted = normalizeOnboardingCompleted(powerUser.luker_onboarding_completed);

        const mutate = () => {
            powerUser.message_complete_notification = Boolean(enabled);
            if (detailMode !== undefined) {
                powerUser.message_complete_notification_detail_mode = normalizeMessageNotificationDetailMode(detailMode);
            }
            if (markCompleted) {
                markOnboardingCompleted(powerUser, SETTINGS_ONBOARDING_IDS.MESSAGE_NOTIFICATION);
            }
        };

        const rollback = () => {
            powerUser.message_complete_notification = prevEnabled;
            powerUser.message_complete_notification_detail_mode = prevDetailMode;
            powerUser.luker_onboarding_completed = [...prevCompleted];
        };

        if (persistMode === 'direct') {
            await persistPowerUserMutation({
                powerUser,
                mutate,
                rollback,
                syncUi: syncMessageNotificationUi,
                saveSettings,
            });
            return;
        }

        mutate();
        syncMessageNotificationUi();
        saveSettingsDebounced();
    }

    async function applyMobileKeepAliveChoice({
        platform,
        choice,
        pipAttempt = null,
        markCompleted = true,
        persistMode = 'direct',
    }) {
        const powerUser = getPowerUser();
        const prevState = {
            android: !!powerUser.luker_mobile_keep_alive_android_enabled,
            harmony: !!powerUser.luker_mobile_keep_alive_harmony_enabled,
            ios: !!powerUser.luker_mobile_keep_alive_ios_enabled,
            webAudio: !!powerUser.luker_mobile_keep_alive_web_audio_enabled,
            webPip: !!powerUser.luker_mobile_keep_alive_web_pip_enabled,
            completed: normalizeOnboardingCompleted(powerUser.luker_onboarding_completed),
        };

        let pipFallbackToast = false;

        if (choice === 'android') {
            const active = await setKeepAliveMode('android');
            if (active !== 'android') {
                throw new Error(tr('Failed to enable Android background keep-alive.'));
            }
        } else if (choice === 'pip') {
            try {
                await (pipAttempt ?? setKeepAliveMode('pip'));
            } catch (_error) {
                pipFallbackToast = true;
            }
            setPipPrimingEnabled(true);
        } else if (choice === 'audio') {
            setPipPrimingEnabled(false);
            releasePipKeepAlive();
        }

        const mutate = () => {
            if (platform === 'android') {
                powerUser.luker_mobile_keep_alive_android_enabled = choice === 'android';
            } else if (platform === 'harmony') {
                powerUser.luker_mobile_keep_alive_harmony_enabled = choice === 'harmony';
            } else if (platform === 'ios') {
                powerUser.luker_mobile_keep_alive_ios_enabled = choice === 'ios';
            } else if (platform === 'web') {
                powerUser.luker_mobile_keep_alive_web_pip_enabled = choice === 'pip';
                powerUser.luker_mobile_keep_alive_web_audio_enabled = choice === 'audio';
            }
            if (markCompleted && (platform === 'android' || platform === 'harmony' || platform === 'ios' || platform === 'web')) {
                markOnboardingCompleted(powerUser, SETTINGS_ONBOARDING_IDS.mobileKeepAliveId(platform));
            }
        };

        // For 'off', clear saved choice BEFORE tearing down PiP/native mode so an
        // async leavepictureinpicture event cannot briefly surface the restore banner.
        const teardownOff = choice === 'off'
            ? async () => {
                cancelScopedKeepAliveDeactivateTimer();
                setPipPrimingEnabled(false);
                if (platform === 'web') {
                    releasePipKeepAlive();
                }
                try {
                    await setKeepAliveMode('off');
                } catch (_) {
                    /* noop */
                }
            }
            : null;

        const rollback = async () => {
            powerUser.luker_mobile_keep_alive_android_enabled = prevState.android;
            powerUser.luker_mobile_keep_alive_harmony_enabled = prevState.harmony;
            powerUser.luker_mobile_keep_alive_ios_enabled = prevState.ios;
            powerUser.luker_mobile_keep_alive_web_audio_enabled = prevState.webAudio;
            powerUser.luker_mobile_keep_alive_web_pip_enabled = prevState.webPip;
            powerUser.luker_onboarding_completed = [...prevState.completed];
            if (choice === 'android' || choice === 'pip') {
                setPipPrimingEnabled(prevState.webPip);
                try {
                    await setKeepAliveMode('off');
                } catch (_) {
                    /* noop */
                }
            }
        };

        if (persistMode === 'direct') {
            await persistPowerUserMutation({
                powerUser,
                mutate,
                beforeSave: teardownOff,
                rollback,
                syncUi: syncMobileKeepAliveUiControls,
                saveSettings,
            });
        } else {
            mutate();
            if (teardownOff) {
                await teardownOff();
            }
            syncMobileKeepAliveUiControls();
            saveSettingsDebounced();
        }

        if (pipFallbackToast) {
            notifyWarning?.(tr('Picture-in-Picture did not open. Send a message or tap the restore button to try again.'));
        }

        return { pipFallbackToast };
    }

    return {
        applyMessageNotificationPreference,
        applyMobileKeepAliveChoice,
    };
}
