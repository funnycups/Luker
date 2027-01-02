import { describe, expect, jest, test } from '@jest/globals';

import {
    createSettingsPreferenceAppliers,
    getNotificationEnvironment,
    isOnboardingCompleted,
    markOnboardingCompleted,
    normalizeOnboardingCompleted,
    NOTIFICATION_PERMISSION_STORAGE_KEY,
    persistPowerUserMutation,
    SETTINGS_ONBOARDING_IDS,
} from '../public/scripts/lib/settings-onboarding-state.js';

describe('SETTINGS_ONBOARDING_IDS & normalizeOnboardingCompleted', () => {
    test('exposes stable v1 IDs and platform ID helper', () => {
        expect(SETTINGS_ONBOARDING_IDS.MESSAGE_NOTIFICATION).toBe('message_notification');
        expect(SETTINGS_ONBOARDING_IDS.WORKBENCH_QUICK_SETUP).toBe('workbench_quick_setup');
        expect(SETTINGS_ONBOARDING_IDS.mobileKeepAliveId('android')).toBe('mobile_keep_alive:android');
        expect(SETTINGS_ONBOARDING_IDS.mobileKeepAliveId('web')).toBe('mobile_keep_alive:web');
        expect(SETTINGS_ONBOARDING_IDS.ALL_V1_IDS).toEqual([
            'message_notification',
            'mobile_keep_alive:android',
            'mobile_keep_alive:ios',
            'mobile_keep_alive:harmony',
            'mobile_keep_alive:web',
            'workbench_quick_setup',
        ]);
        expect(NOTIFICATION_PERMISSION_STORAGE_KEY).toBe('luker.onboarding.notificationPermission');
    });

    test('normalizes malformed, null, duplicate, and blank entries cleanly (Review Focus #3)', () => {
        expect(normalizeOnboardingCompleted(undefined)).toEqual([]);
        expect(normalizeOnboardingCompleted(null)).toEqual([]);
        expect(normalizeOnboardingCompleted('message_notification')).toEqual([]);
        expect(normalizeOnboardingCompleted(42)).toEqual([]);
        expect(normalizeOnboardingCompleted({})).toEqual([]);
        expect(normalizeOnboardingCompleted([
            'message_notification',
            '  ',
            '',
            null,
            123,
            'mobile_keep_alive:ios',
            'message_notification',
            ' mobile_keep_alive:web ',
        ])).toEqual([
            'message_notification',
            'mobile_keep_alive:ios',
            'mobile_keep_alive:web',
        ]);
    });

    test('isOnboardingCompleted and markOnboardingCompleted are idempotent and preserve existing IDs', () => {
        const powerUser = { luker_onboarding_completed: ['mobile_keep_alive:android'] };

        expect(isOnboardingCompleted(powerUser, 'mobile_keep_alive:android')).toBe(true);
        expect(isOnboardingCompleted(powerUser, 'message_notification')).toBe(false);

        expect(markOnboardingCompleted(powerUser, 'message_notification')).toBe(true);
        expect(markOnboardingCompleted(powerUser, 'message_notification')).toBe(false);
        expect(powerUser.luker_onboarding_completed).toEqual([
            'mobile_keep_alive:android',
            'message_notification',
        ]);
    });
});

describe('getNotificationEnvironment', () => {
    test('detects iOS, Android, HarmonyOS, browser secure/insecure, and unsupported runtimes', () => {
        expect(getNotificationEnvironment({
            LukerIOS: { notifyMessageFinished() {} },
        })).toEqual({ supported: true, kind: 'ios', browserPermission: null });

        expect(getNotificationEnvironment({
            LukerAndroid: { notifyMessageFinished() {} },
        })).toEqual({ supported: true, kind: 'android', browserPermission: null });

        expect(getNotificationEnvironment({
            LukerHarmony: { setGenerationActive() {}, notifyMessageFinished() {} },
            Notification: Object.assign(function Notification() {}, { permission: 'default' }),
            isSecureContext: true,
        })).toEqual({ supported: true, kind: 'harmony', browserPermission: null });

        expect(getNotificationEnvironment({
            LukerHarmony: { setGenerationActive() {} },
            Notification: Object.assign(function Notification() {}, { permission: 'default' }),
            isSecureContext: true,
        })).toEqual({ supported: false, kind: 'unsupported', browserPermission: null });

        expect(getNotificationEnvironment({
            Notification: Object.assign(function Notification() {}, { permission: 'default' }),
            isSecureContext: false,
        })).toEqual({ supported: false, kind: 'unsupported', browserPermission: null });

        expect(getNotificationEnvironment({
            Notification: Object.assign(function Notification() {}, { permission: 'granted' }),
            isSecureContext: true,
        })).toEqual({ supported: true, kind: 'browser', browserPermission: 'granted' });

        expect(getNotificationEnvironment({
            Notification: Object.assign(function Notification() {}, { permission: 'denied' }),
            isSecureContext: true,
        })).toEqual({ supported: true, kind: 'browser', browserPermission: 'denied' });

        expect(getNotificationEnvironment({})).toEqual({
            supported: false,
            kind: 'unsupported',
            browserPermission: null,
        });
    });
});

describe('persistPowerUserMutation', () => {
    test('keeps mutation and syncs UI once on successful save', async () => {
        const powerUser = { message_complete_notification: false, luker_onboarding_completed: [] };
        const syncUi = jest.fn();
        const saveSettings = jest.fn(async (_loop, options) => {
            options?.onSaved?.();
            return { ok: true, status: 'saved' };
        });

        await persistPowerUserMutation({
            powerUser,
            mutate: () => {
                powerUser.message_complete_notification = true;
                markOnboardingCompleted(powerUser, 'message_notification');
            },
            rollback: () => {
                powerUser.message_complete_notification = false;
                powerUser.luker_onboarding_completed = [];
            },
            syncUi,
            saveSettings,
        });

        expect(powerUser.message_complete_notification).toBe(true);
        expect(powerUser.luker_onboarding_completed).toEqual(['message_notification']);
        expect(syncUi).toHaveBeenCalledTimes(1);
        expect(saveSettings).toHaveBeenCalledWith(0, expect.objectContaining({ onSaved: expect.any(Function) }));
        expect(saveSettings.mock.calls[0][1].directSave).not.toBe(true);
    });

    test('keeps mutation when save is deferred without rolling back', async () => {
        const powerUser = { message_complete_notification: false };
        const rollback = jest.fn();
        const saveSettings = jest.fn(async () => ({ ok: false, status: 'deferred' }));

        await persistPowerUserMutation({
            powerUser,
            mutate: () => { powerUser.message_complete_notification = true; },
            rollback,
            saveSettings,
        });

        expect(rollback).not.toHaveBeenCalled();
        expect(powerUser.message_complete_notification).toBe(true);
    });

    test('rolls back mutation and re-syncs UI when save returns non-ok failure (Review Focus #2)', async () => {
        const powerUser = { message_complete_notification: false, luker_onboarding_completed: [] };
        const syncUi = jest.fn();
        const saveSettings = jest.fn(async () => ({ ok: false, status: 'error', error: 'disk full' }));

        await expect(persistPowerUserMutation({
            powerUser,
            mutate: () => {
                powerUser.message_complete_notification = true;
                markOnboardingCompleted(powerUser, 'message_notification');
            },
            rollback: () => {
                powerUser.message_complete_notification = false;
                powerUser.luker_onboarding_completed = [];
            },
            syncUi,
            saveSettings,
        })).rejects.toThrow(/disk full/);

        expect(powerUser.message_complete_notification).toBe(false);
        expect(powerUser.luker_onboarding_completed).toEqual([]);
        expect(syncUi).toHaveBeenCalledTimes(2);
    });

    test('rolls back mutation when saveSettings throws before onSaved (Review Focus #2)', async () => {
        const powerUser = { message_complete_notification: false };
        const syncUi = jest.fn();
        const saveSettings = jest.fn(async () => {
            throw new Error('HTTP 500');
        });

        await expect(persistPowerUserMutation({
            powerUser,
            mutate: () => { powerUser.message_complete_notification = true; },
            rollback: () => { powerUser.message_complete_notification = false; },
            syncUi,
            saveSettings,
        })).rejects.toThrow('HTTP 500');

        expect(powerUser.message_complete_notification).toBe(false);
        expect(syncUi).toHaveBeenCalledTimes(2);
    });

    test('does not roll back if a post-onSaved listener throws after server acknowledged persistence', async () => {
        const powerUser = { message_complete_notification: false };
        const rollback = jest.fn();
        const saveSettings = jest.fn(async (_loop, options) => {
            options?.onSaved?.();
            throw new Error('SETTINGS_UPDATED listener error');
        });

        await expect(persistPowerUserMutation({
            powerUser,
            mutate: () => { powerUser.message_complete_notification = true; },
            rollback,
            saveSettings,
        })).resolves.toMatchObject({ persisted: true });

        expect(rollback).not.toHaveBeenCalled();
        expect(powerUser.message_complete_notification).toBe(true);
    });

    test('awaits async rollback before re-syncing UI on persistence failure (Final Fix #1)', async () => {
        const order = [];
        const saveSettings = jest.fn(async () => ({ ok: false, status: 'error', error: 'write failed' }));

        await expect(persistPowerUserMutation({
            mutate: () => { order.push('mutate'); },
            rollback: async () => {
                order.push('rollback:start');
                await Promise.resolve();
                order.push('rollback:done');
            },
            syncUi: () => { order.push('syncUi'); },
            saveSettings,
        })).rejects.toThrow('write failed');

        expect(order).toEqual(['mutate', 'syncUi', 'rollback:start', 'rollback:done', 'syncUi']);
    });
});

describe('createSettingsPreferenceAppliers', () => {
    function makeAppliers(overrides = {}) {
        const powerUser = {
            message_complete_notification: false,
            message_complete_notification_detail_mode: 'content',
            luker_mobile_keep_alive_android_enabled: false,
            luker_mobile_keep_alive_harmony_enabled: false,
            luker_mobile_keep_alive_ios_enabled: false,
            luker_mobile_keep_alive_web_audio_enabled: false,
            luker_mobile_keep_alive_web_pip_enabled: false,
            luker_onboarding_completed: [],
            ...(overrides.powerUser || {}),
        };
        let activeMode = overrides.initialActiveMode || 'off';
        const syncStates = [];
        const saveSettings = overrides.saveSettings || jest.fn(async (_loop, options) => {
            options?.onSaved?.();
            return { ok: true, status: 'saved' };
        });
        const saveSettingsDebounced = overrides.saveSettingsDebounced || jest.fn();
        const setKeepAliveMode = overrides.setKeepAliveMode || jest.fn(async (mode) => {
            await Promise.resolve();
            activeMode = mode;
            return mode;
        });
        const setPipPrimingEnabled = overrides.setPipPrimingEnabled || jest.fn();
        const releasePipKeepAlive = overrides.releasePipKeepAlive || jest.fn();
        const cancelScopedKeepAliveDeactivateTimer = overrides.cancelScopedKeepAliveDeactivateTimer || jest.fn();
        const syncMessageNotificationUi = overrides.syncMessageNotificationUi || jest.fn();
        const syncMobileKeepAliveUiControls = overrides.syncMobileKeepAliveUiControls || jest.fn(() => {
            syncStates.push({
                activeMode,
                webPip: powerUser.luker_mobile_keep_alive_web_pip_enabled,
                android: powerUser.luker_mobile_keep_alive_android_enabled,
            });
        });
        const notifyWarning = overrides.notifyWarning || jest.fn();

        const appliers = createSettingsPreferenceAppliers({
            getPowerUser: () => powerUser,
            normalizeMessageNotificationDetailMode: (v) => (v === 'status' ? 'status' : 'content'),
            syncMessageNotificationUi,
            syncMobileKeepAliveUiControls,
            cancelScopedKeepAliveDeactivateTimer,
            setKeepAliveMode,
            setPipPrimingEnabled,
            releasePipKeepAlive,
            saveSettings,
            saveSettingsDebounced,
            notifyWarning,
            translate: (key) => key,
        });

        return {
            appliers,
            powerUser,
            syncStates,
            getActiveMode: () => activeMode,
            saveSettings,
            saveSettingsDebounced,
            setKeepAliveMode,
            setPipPrimingEnabled,
            releasePipKeepAlive,
            cancelScopedKeepAliveDeactivateTimer,
            syncMessageNotificationUi,
            syncMobileKeepAliveUiControls,
            notifyWarning,
        };
    }

    test('Web PiP persistence-failure rollback awaits setKeepAliveMode("off") before syncing checkbox UI (Final Fix #1)', async () => {
        const h = makeAppliers({
            saveSettings: jest.fn(async () => ({ ok: false, status: 'error', error: 'HTTP 500' })),
        });

        await expect(h.appliers.applyMobileKeepAliveChoice({
            platform: 'web',
            choice: 'pip',
            persistMode: 'direct',
        })).rejects.toThrow('HTTP 500');

        expect(h.powerUser.luker_mobile_keep_alive_web_pip_enabled).toBe(false);
        expect(h.powerUser.luker_onboarding_completed).toEqual([]);
        expect(h.getActiveMode()).toBe('off');
        // Final syncUi must observe activeMode === 'off' and webPip === false so checkbox is unchecked
        expect(h.syncStates.at(-1)).toEqual({ activeMode: 'off', webPip: false, android: false });
    });

    test('clearing keep-alive ("off") resets web_pip_enabled before setKeepAliveMode("off") runs so restore banner cannot flash mid-teardown (Final Fix #2)', async () => {
        const observedDuringTeardown = [];
        const h = makeAppliers({
            powerUser: { luker_mobile_keep_alive_web_pip_enabled: true },
            initialActiveMode: 'pip',
            setKeepAliveMode: jest.fn(async (mode) => {
                observedDuringTeardown.push({
                    mode,
                    webPip: h.powerUser.luker_mobile_keep_alive_web_pip_enabled,
                });
                return mode;
            }),
        });

        await h.appliers.applyMobileKeepAliveChoice({
            platform: 'web',
            choice: 'off',
            persistMode: 'debounced',
        });

        expect(observedDuringTeardown).toEqual([{ mode: 'off', webPip: false }]);
        expect(h.powerUser.luker_onboarding_completed).toContain('mobile_keep_alive:web');
        expect(h.saveSettingsDebounced).toHaveBeenCalledTimes(1);
    });

    test('Android activation returning off throws without mutating power_user or saving (Final Fix #2)', async () => {
        const h = makeAppliers({
            setKeepAliveMode: jest.fn(async () => 'off'),
        });

        await expect(h.appliers.applyMobileKeepAliveChoice({
            platform: 'android',
            choice: 'android',
            persistMode: 'direct',
        })).rejects.toThrow('Failed to enable Android background keep-alive.');

        expect(h.powerUser.luker_mobile_keep_alive_android_enabled).toBe(false);
        expect(h.powerUser.luker_onboarding_completed).toEqual([]);
        expect(h.saveSettings).not.toHaveBeenCalled();
    });

    test('Web PiP fallback saves preference, enables priming, and warns when PiP entry rejects (Final Fix #2)', async () => {
        const h = makeAppliers();
        const rejectedAttempt = Promise.reject(new Error('PiP blocked'));
        rejectedAttempt.catch(() => {});

        const result = await h.appliers.applyMobileKeepAliveChoice({
            platform: 'web',
            choice: 'pip',
            pipAttempt: rejectedAttempt,
            persistMode: 'direct',
        });

        expect(result.pipFallbackToast).toBe(true);
        expect(h.powerUser.luker_mobile_keep_alive_web_pip_enabled).toBe(true);
        expect(h.powerUser.luker_onboarding_completed).toContain('mobile_keep_alive:web');
        expect(h.setPipPrimingEnabled).toHaveBeenCalledWith(true);
        expect(h.notifyWarning).toHaveBeenCalledTimes(1);
    });

    test('applyMessageNotificationPreference debounced path updates state, marks completed, and syncs UI (Final Fix #2)', async () => {
        const h = makeAppliers();

        await h.appliers.applyMessageNotificationPreference({
            enabled: true,
            detailMode: 'status',
            markCompleted: true,
            persistMode: 'debounced',
        });

        expect(h.powerUser.message_complete_notification).toBe(true);
        expect(h.powerUser.message_complete_notification_detail_mode).toBe('status');
        expect(h.powerUser.luker_onboarding_completed).toContain('message_notification');
        expect(h.syncMessageNotificationUi).toHaveBeenCalledTimes(1);
        expect(h.saveSettingsDebounced).toHaveBeenCalledTimes(1);
    });

    test('background persistMode resolves before save settles, saves incrementally, and fires onPersistSuccess only after persistence', async () => {
        let resolveSave;
        const saveSettings = jest.fn((_loop, options) => new Promise((resolve) => {
            resolveSave = () => {
                options?.onSaved?.();
                resolve({ ok: true, status: 'saved' });
            };
        }));
        const h = makeAppliers({ saveSettings });
        const onPersistSuccess = jest.fn();
        const onPersistError = jest.fn();

        const result = await h.appliers.applyMessageNotificationPreference({
            enabled: false,
            markCompleted: true,
            persistMode: 'background',
            onPersistSuccess,
            onPersistError,
        });

        // Returned immediately while network save is still in flight; local state and UI already updated.
        expect(h.powerUser.message_complete_notification).toBe(false);
        expect(h.powerUser.luker_onboarding_completed).toEqual(['message_notification']);
        expect(h.syncMessageNotificationUi).toHaveBeenCalledTimes(1);
        expect(saveSettings).toHaveBeenCalledTimes(1);
        expect(saveSettings.mock.calls[0][1].directSave).not.toBe(true);
        expect(onPersistSuccess).not.toHaveBeenCalled();
        expect(onPersistError).not.toHaveBeenCalled();

        resolveSave();
        await result.savePromise;

        expect(onPersistSuccess).toHaveBeenCalledTimes(1);
        expect(onPersistError).not.toHaveBeenCalled();
    });

    test('background persistMode rolls back only this prompt ID without clobbering sibling onboarding completions and fires onPersistError', async () => {
        let failFirstSave;
        const saveSettings = jest.fn(() => new Promise((resolve) => {
            failFirstSave = () => resolve({ ok: false, status: 'failed', error: 'HTTP 503' });
        }));
        const h = makeAppliers({ saveSettings });
        const onPersistSuccess = jest.fn();
        const onPersistError = jest.fn();

        const first = await h.appliers.applyMessageNotificationPreference({
            enabled: true,
            detailMode: 'status',
            markCompleted: true,
            persistMode: 'background',
            onPersistSuccess,
            onPersistError,
        });

        // Simulate second onboarding modal completing concurrently while first save is still in flight.
        markOnboardingCompleted(h.powerUser, 'mobile_keep_alive:android');

        failFirstSave();
        await first.savePromise;

        expect(h.powerUser.message_complete_notification).toBe(false);
        expect(h.powerUser.message_complete_notification_detail_mode).toBe('content');
        expect(h.powerUser.luker_onboarding_completed).toEqual(['mobile_keep_alive:android']);
        expect(h.syncMessageNotificationUi).toHaveBeenCalledTimes(2);
        expect(onPersistSuccess).not.toHaveBeenCalled();
        expect(onPersistError).toHaveBeenCalledTimes(1);
        expect(String(onPersistError.mock.calls[0][0]?.message)).toContain('HTTP 503');
    });

    test('mobile keep-alive background persistMode awaits local activation then resolves before save settles and rolls back on save failure', async () => {
        let resolveSave;
        const saveSettings = jest.fn(() => new Promise((resolve) => {
            resolveSave = resolve;
        }));
        const h = makeAppliers({ saveSettings });
        const onPersistSuccess = jest.fn();
        const onPersistError = jest.fn();

        const result = await h.appliers.applyMobileKeepAliveChoice({
            platform: 'android',
            choice: 'android',
            markCompleted: true,
            persistMode: 'background',
            onPersistSuccess,
            onPersistError,
        });

        expect(h.getActiveMode()).toBe('android');
        expect(h.powerUser.luker_mobile_keep_alive_android_enabled).toBe(true);
        expect(h.powerUser.luker_onboarding_completed).toEqual(['mobile_keep_alive:android']);
        expect(saveSettings).toHaveBeenCalledTimes(1);
        expect(saveSettings.mock.calls[0][1].directSave).not.toBe(true);
        expect(onPersistSuccess).not.toHaveBeenCalled();

        resolveSave({ ok: false, status: 'failed', error: 'disk full' });
        await result.savePromise;

        expect(h.powerUser.luker_mobile_keep_alive_android_enabled).toBe(false);
        expect(h.powerUser.luker_onboarding_completed).toEqual([]);
        expect(h.getActiveMode()).toBe('off');
        expect(onPersistSuccess).not.toHaveBeenCalled();
        expect(onPersistError).toHaveBeenCalledTimes(1);
        expect(String(onPersistError.mock.calls[0][0]?.message)).toContain('disk full');
    });

    test('background persistMode does not fire onPersistSuccess when save is deferred', async () => {
        const h = makeAppliers({
            saveSettings: jest.fn(async () => ({ ok: false, status: 'deferred', reason: 'not_ready' })),
        });
        const onPersistSuccess = jest.fn();
        const onPersistError = jest.fn();

        const result = await h.appliers.applyMessageNotificationPreference({
            enabled: false,
            markCompleted: true,
            persistMode: 'background',
            onPersistSuccess,
            onPersistError,
        });
        await result.savePromise;

        expect(h.powerUser.luker_onboarding_completed).toEqual(['message_notification']);
        expect(onPersistSuccess).not.toHaveBeenCalled();
        expect(onPersistError).not.toHaveBeenCalled();
    });
});
