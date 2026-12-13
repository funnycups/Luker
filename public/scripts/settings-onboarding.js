// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Independent startup onboarding prompts for Luker user settings:
//   1. Generation Complete Notification (account-level, once)
//   2. Device notification permission authorization (device-local, when already enabled)
//   3. Background keep-alive on mobile (once per mobile platform type)

import { showActionOnboardingModal, showChoiceOnboardingModal } from './lens-shared/onboarding-modal.js';
import { accountLocalStorage } from './lens-shared/current-account.js';
import {
    isOnboardingCompleted,
    NOTIFICATION_PERMISSION_STORAGE_KEY,
    SETTINGS_ONBOARDING_IDS,
} from './lib/settings-onboarding-state.js';

const MOBILE_PLATFORMS = new Set(['android', 'ios', 'harmony', 'web']);

function makeTranslator(translateFn) {
    const fn = typeof translateFn === 'function'
        ? translateFn
        : (key) => globalThis.Luker?.getContext?.()?.translate?.(key) ?? String(key ?? '');
    return (key, ...values) => String(fn(key) ?? key).replace(/\$\{(\d+)\}/g, (_, idx) => String(values[Number(idx)] ?? ''));
}

function isPlatformKeepAliveEnabled(powerUser, platform) {
    if (!powerUser) return false;
    switch (platform) {
        case 'android':
            return Boolean(powerUser.luker_mobile_keep_alive_android_enabled);
        case 'ios':
            return Boolean(powerUser.luker_mobile_keep_alive_ios_enabled);
        case 'harmony':
            return Boolean(powerUser.luker_mobile_keep_alive_harmony_enabled);
        case 'web':
            return Boolean(powerUser.luker_mobile_keep_alive_web_audio_enabled || powerUser.luker_mobile_keep_alive_web_pip_enabled);
        default:
            return false;
    }
}

function buildKeepAliveOptions(platform, availableWebModes, tr) {
    const offOption = {
        value: 'off',
        title: tr('Keep off'),
        description: tr('Leave background keep-alive disabled on this platform. You can change this anytime in User Settings.'),
        recommended: false,
    };

    if (platform === 'android') {
        return {
            initialValue: 'android',
            options: [
                {
                    value: 'android',
                    title: tr('Enable background keep-alive'),
                    description: tr('Uses an Android foreground service to keep generation running while Luker is in the background.'),
                    recommended: true,
                },
                offOption,
            ],
        };
    }

    if (platform === 'ios') {
        return {
            initialValue: 'ios',
            options: [
                {
                    value: 'ios',
                    title: tr('Enable background keep-alive'),
                    description: tr('Requests an iOS background task while a reply is generating. The system may still pause the app under resource pressure.'),
                    recommended: true,
                },
                offOption,
            ],
        };
    }

    if (platform === 'harmony') {
        return {
            initialValue: 'harmony',
            options: [
                {
                    value: 'harmony',
                    title: tr('Enable background keep-alive'),
                    description: tr('Holds a HarmonyOS background transfer task while a reply is generating so requests continue in the background.'),
                    recommended: true,
                },
                offOption,
            ],
        };
    }

    if (platform === 'web') {
        const options = [];
        const hasPip = Boolean(availableWebModes?.pip);
        const hasAudio = Boolean(availableWebModes?.audio);
        if (hasPip) {
            options.push({
                value: 'pip',
                title: tr('Picture-in-Picture'),
                description: tr('Opens a small floating window showing generation progress without interrupting music.'),
                recommended: true,
            });
        }
        if (hasAudio) {
            options.push({
                value: 'audio',
                title: tr('Audio keep-alive'),
                description: tr('Uses a silent media session only while generating. Other music or video apps will pause during generation.'),
                recommended: !hasPip,
            });
        }
        if (options.length === 0) {
            return { initialValue: 'off', options: [] };
        }
        options.push(offOption);
        return {
            initialValue: options[0].value,
            options,
        };
    }

    return { initialValue: 'off', options: [] };
}

/**
 * Creates the independent startup settings onboarding controller.
 * @param {{
 *   getPowerUser: () => Record<string, any>,
 *   getNotificationEnvironment: () => { supported: boolean, kind: 'ios' | 'android' | 'browser' | 'unsupported', browserPermission: 'default' | 'granted' | 'denied' | null },
 *   ensureMessageNotificationPermission: () => Promise<boolean>,
 *   applyMessageNotificationPreference: (opts: { enabled: boolean, detailMode?: string, markCompleted?: boolean, persistMode?: 'direct' | 'background' | 'debounced', onPersistSuccess?: Function, onPersistError?: Function }) => Promise<any>,
 *   applyMobileKeepAliveChoice: (opts: { platform: string, choice: string, pipAttempt?: Promise<any> | null, markCompleted?: boolean, persistMode?: 'direct' | 'background' | 'debounced', onPersistSuccess?: Function, onPersistError?: Function }) => Promise<any>,
 *   isMobile: () => boolean,
 *   hasNativeKeepAliveBridge: () => boolean,
 *   isKeepAliveSupported: () => boolean,
 *   getKeepAlivePlatform: () => string,
 *   getAvailableWebModes: () => { pip: boolean, audio: boolean },
 *   primePipKeepAlive: () => void,
 *   releasePipKeepAlive: () => void,
 *   setKeepAliveMode: (mode: string) => Promise<any>,
 *   getDeviceStorage?: () => { getItem: Function, setItem: Function, removeItem: Function },
 *   host?: HTMLElement | null,
 *   translate?: ((key: string) => string) | null,
 *   win?: Window | any,
 * }} deps
 */
export function createSettingsOnboardingController({
    getPowerUser,
    getNotificationEnvironment,
    ensureMessageNotificationPermission,
    applyMessageNotificationPreference,
    applyMobileKeepAliveChoice,
    isMobile,
    hasNativeKeepAliveBridge,
    isKeepAliveSupported,
    getKeepAlivePlatform,
    getAvailableWebModes,
    primePipKeepAlive,
    releasePipKeepAlive,
    setKeepAliveMode,
    getDeviceStorage = () => accountLocalStorage(null),
    host = null,
    translate = null,
    win = globalThis.window,
}) {
    const tr = makeTranslator(translate);
    let started = false;
    let completed = false;
    const registeredById = new Map();
    const pendingExtensionQueue = [];
    let activeExtensionDrain = null;

    const getHost = () => host || win?.document?.body || document.body;

    function isBuiltInPromptId(id) {
        return id === SETTINGS_ONBOARDING_IDS.MESSAGE_NOTIFICATION
            || id === 'message_notification_permission'
            || id.startsWith(SETTINGS_ONBOARDING_IDS.MOBILE_KEEP_ALIVE_PREFIX);
    }

    async function drainExtensionPrompts(shown = null, { markCompletedOnEmpty = false } = {}) {
        while (pendingExtensionQueue.length > 0) {
            const entry = pendingExtensionQueue.shift();
            if (!entry || !entry.active) {
                continue;
            }

            let shouldRun = false;
            try {
                shouldRun = Boolean(entry.shouldPrompt());
            } catch (error) {
                console.error(`[settings-onboarding] shouldPrompt failed for "${entry.id}":`, error);
                continue;
            }

            if (!shouldRun || !entry.active) {
                continue;
            }

            if (Array.isArray(shown)) {
                shown.push(entry.id);
            }

            try {
                await entry.run();
            } catch (error) {
                console.error(`[settings-onboarding] Prompt "${entry.id}" failed:`, error);
            }
        }

        if (markCompletedOnEmpty) {
            completed = true;
        }
    }

    function schedulePostCompletionDrain() {
        if (activeExtensionDrain) {
            return activeExtensionDrain;
        }
        activeExtensionDrain = Promise.resolve()
            .then(() => drainExtensionPrompts(null))
            .finally(() => {
                activeExtensionDrain = null;
                if (pendingExtensionQueue.length > 0) {
                    schedulePostCompletionDrain();
                }
            });
        return activeExtensionDrain;
    }

    const prompts = [
        {
            getId: () => SETTINGS_ONBOARDING_IDS.MESSAGE_NOTIFICATION,
            shouldPrompt: () => {
                const powerUser = getPowerUser();
                if (!powerUser) return false;
                if (isOnboardingCompleted(powerUser, SETTINGS_ONBOARDING_IDS.MESSAGE_NOTIFICATION)) return false;
                if (powerUser.message_complete_notification) return false;
                const env = getNotificationEnvironment();
                if (!env?.supported) return false;
                if (env.kind === 'browser' && env.browserPermission === 'denied') return false;
                return true;
            },
            run: async () => {
                const env = getNotificationEnvironment();
                const options = [
                    {
                        value: 'content',
                        title: tr('Include message content'),
                        description: tr('Send a notification with a preview of the generated reply.'),
                        recommended: true,
                    },
                    {
                        value: 'status',
                        title: tr('Status only'),
                        description: tr('Notify when generation completes or fails without showing reply text.'),
                        recommended: false,
                    },
                    {
                        value: 'off',
                        title: tr('Keep off'),
                        description: tr('Do not send background notifications. You can change this anytime in User Settings.'),
                        recommended: false,
                    },
                ];

                await showChoiceOnboardingModal({
                    title: tr('Generation Complete Notification'),
                    intro: tr('Receive a system notification when a reply finishes generating while Luker is in the background.'),
                    iconName: 'bell',
                    options,
                    initialValue: 'content',
                    confirmLabel: tr('Confirm'),
                    laterLabel: tr('Decide later'),
                    errorTitle: tr('Failed to update notification settings.'),
                    onConfirm: async (choice) => {
                        const persistHandlers = {
                            persistMode: 'background',
                            onPersistSuccess: () => {
                                win?.toastr?.success?.(tr('Notification settings saved.'));
                            },
                            onPersistError: (error) => {
                                win?.toastr?.error?.(
                                    String(error?.message || error || tr('Unknown error')),
                                    tr('Failed to update notification settings.'),
                                );
                            },
                        };

                        if (choice === 'off') {
                            await applyMessageNotificationPreference({
                                enabled: false,
                                markCompleted: true,
                                ...persistHandlers,
                            });
                            return;
                        }

                        const granted = await ensureMessageNotificationPermission();
                        if (!granted) {
                            throw new Error(tr('Notification permission was not granted. Allow notifications in your browser or system settings, or choose Keep off.'));
                        }

                        const storage = getDeviceStorage();
                        if (env.kind === 'ios') {
                            storage?.setItem?.(NOTIFICATION_PERMISSION_STORAGE_KEY, 'handled');
                        } else if (storage?.getItem?.(NOTIFICATION_PERMISSION_STORAGE_KEY) === 'dismissed') {
                            storage?.removeItem?.(NOTIFICATION_PERMISSION_STORAGE_KEY);
                        }

                        await applyMessageNotificationPreference({
                            enabled: true,
                            detailMode: choice,
                            markCompleted: true,
                            ...persistHandlers,
                        });
                    },
                    host: getHost(),
                    translate,
                    win,
                    backdropClass: 'so-backdrop so-notification-backdrop',
                    dialogClass: 'so-dialog so-notification-dialog',
                });
            },
        },
        {
            getId: () => 'message_notification_permission',
            shouldPrompt: () => {
                const powerUser = getPowerUser();
                if (!powerUser || !powerUser.message_complete_notification) return false;
                const env = getNotificationEnvironment();
                if (!env?.supported) return false;
                const storage = getDeviceStorage();
                const storedState = storage?.getItem?.(NOTIFICATION_PERMISSION_STORAGE_KEY);

                if (env.kind === 'ios') {
                    return storedState !== 'handled' && storedState !== 'dismissed';
                }
                if (env.kind === 'browser') {
                    return env.browserPermission === 'default' && storedState !== 'dismissed';
                }
                return false;
            },
            run: async () => {
                const env = getNotificationEnvironment();
                const storage = getDeviceStorage();

                await showActionOnboardingModal({
                    title: tr('Allow Background Notifications'),
                    intro: tr('Generation Complete Notification is enabled on your account, but this device has not granted notification permission yet.'),
                    note: tr('Allow notifications so this device can alert you when replies finish in the background.'),
                    iconName: 'bell',
                    primaryLabel: tr('Allow notifications'),
                    secondaryLabel: tr('Do not ask on this device'),
                    errorTitle: tr('Notification permission not granted.'),
                    onPrimary: async () => {
                        const granted = await ensureMessageNotificationPermission();
                        if (env.kind === 'ios') {
                            storage?.setItem?.(NOTIFICATION_PERMISSION_STORAGE_KEY, 'handled');
                            if (!granted) {
                                throw new Error(tr('Notification permission was denied. Allow notifications for Luker in iOS Settings to receive background alerts.'));
                            }
                            win?.toastr?.success?.(tr('Notifications enabled on this device.'));
                            return;
                        }

                        const updatedEnv = getNotificationEnvironment();
                        if (granted && updatedEnv.browserPermission === 'granted') {
                            if (storage?.getItem?.(NOTIFICATION_PERMISSION_STORAGE_KEY) === 'dismissed') {
                                storage?.removeItem?.(NOTIFICATION_PERMISSION_STORAGE_KEY);
                            }
                            win?.toastr?.success?.(tr('Notifications enabled on this device.'));
                            return;
                        }
                        if (updatedEnv.browserPermission === 'denied') {
                            throw new Error(tr('Notifications are blocked for this site. Allow notifications in your browser settings to receive background alerts.'));
                        }
                        throw new Error(tr('The browser permission prompt was dismissed. Click Allow notifications to try again.'));
                    },
                    onSecondary: () => {
                        storage?.setItem?.(NOTIFICATION_PERMISSION_STORAGE_KEY, 'dismissed');
                    },
                    host: getHost(),
                    translate,
                    win,
                    backdropClass: 'so-backdrop so-notification-permission-backdrop',
                    dialogClass: 'so-dialog so-notification-permission-dialog',
                });
            },
        },
        {
            getId: () => SETTINGS_ONBOARDING_IDS.mobileKeepAliveId(getKeepAlivePlatform()),
            shouldPrompt: () => {
                if (!isMobile() && !hasNativeKeepAliveBridge()) return false;
                if (!isKeepAliveSupported()) return false;
                const platform = getKeepAlivePlatform();
                if (!MOBILE_PLATFORMS.has(platform)) return false;

                const powerUser = getPowerUser();
                if (!powerUser) return false;
                const id = SETTINGS_ONBOARDING_IDS.mobileKeepAliveId(platform);
                if (isOnboardingCompleted(powerUser, id)) return false;
                if (isPlatformKeepAliveEnabled(powerUser, platform)) return false;

                if (platform === 'web') {
                    const available = getAvailableWebModes();
                    if (!available?.pip && !available?.audio) return false;
                }
                return true;
            },
            run: async () => {
                const platform = getKeepAlivePlatform();
                const availableWebModes = platform === 'web' ? getAvailableWebModes() : { pip: false, audio: false };
                const { initialValue, options } = buildKeepAliveOptions(platform, availableWebModes, tr);
                if (options.length === 0) return;

                await showChoiceOnboardingModal({
                    title: tr('Background keep-alive on mobile'),
                    intro: tr('Keep AI generation running when you switch apps or lock your screen on this device.'),
                    iconName: 'smartphone',
                    options,
                    initialValue,
                    confirmLabel: tr('Confirm'),
                    laterLabel: tr('Decide later'),
                    errorTitle: tr('Failed to update background keep-alive.'),
                    onOptionSelected: () => {
                        if (platform === 'web' && availableWebModes?.pip) {
                            primePipKeepAlive();
                        }
                    },
                    onBeforeConfirmSync: (choice) => {
                        if (platform === 'web' && choice === 'pip') {
                            const attempt = setKeepAliveMode('pip');
                            attempt?.catch?.(() => { /* handled in applyMobileKeepAliveChoice */ });
                            return attempt;
                        }
                        return null;
                    },
                    onConfirm: async (choice, pipAttempt) => {
                        await applyMobileKeepAliveChoice({
                            platform,
                            choice,
                            pipAttempt,
                            markCompleted: true,
                            persistMode: 'background',
                            onPersistSuccess: () => {
                                win?.toastr?.success?.(tr('Background keep-alive settings saved.'));
                            },
                            onPersistError: (error) => {
                                win?.toastr?.error?.(
                                    String(error?.message || error || tr('Unknown error')),
                                    tr('Failed to update background keep-alive.'),
                                );
                            },
                        });
                    },
                    onDismiss: () => {
                        if (platform === 'web') {
                            releasePipKeepAlive();
                        }
                    },
                    host: getHost(),
                    translate,
                    win,
                    backdropClass: 'so-backdrop so-keep-alive-backdrop',
                    dialogClass: 'so-dialog so-keep-alive-dialog',
                });
            },
        },
    ];

    return {
        /**
         * Registers an extension onboarding prompt to execute sequentially after built-in prompts.
         * @param {{ id: string, shouldPrompt: () => boolean, run: () => Promise<void> }} promptDef
         * @returns {() => void} Unregister callback
         */
        registerPrompt(promptDef) {
            if (!promptDef || typeof promptDef !== 'object') {
                throw new TypeError('[settings-onboarding] registerPrompt requires a prompt descriptor object');
            }
            const id = typeof promptDef.id === 'string' ? promptDef.id.trim() : '';
            if (!id) {
                throw new TypeError('[settings-onboarding] registerPrompt requires a non-empty string id');
            }
            if (typeof promptDef.shouldPrompt !== 'function') {
                throw new TypeError(`[settings-onboarding] Prompt "${id}" requires a shouldPrompt() function`);
            }
            if (typeof promptDef.run !== 'function') {
                throw new TypeError(`[settings-onboarding] Prompt "${id}" requires a run() function`);
            }
            if (isBuiltInPromptId(id) || registeredById.has(id)) {
                return () => {};
            }

            const entry = {
                id,
                shouldPrompt: promptDef.shouldPrompt,
                run: promptDef.run,
                active: true,
            };
            registeredById.set(id, entry);
            pendingExtensionQueue.push(entry);

            if (completed) {
                schedulePostCompletionDrain();
            }

            return () => {
                if (!entry.active) {
                    return;
                }
                entry.active = false;
                if (registeredById.get(id) === entry) {
                    registeredById.delete(id);
                }
                const idx = pendingExtensionQueue.indexOf(entry);
                if (idx !== -1) {
                    pendingExtensionQueue.splice(idx, 1);
                }
            };
        },
        async runStartupOnboarding({ waitForPrerequisites = null } = {}) {
            if (started) {
                return { shown: [] };
            }
            started = true;

            if (typeof waitForPrerequisites === 'function') {
                try {
                    await waitForPrerequisites();
                } catch (gateError) {
                    console.error('[settings-onboarding] Prerequisites gate failed:', gateError);
                }
            }

            const shown = [];
            try {
                for (const prompt of prompts) {
                    if (!prompt.shouldPrompt()) continue;
                    const promptId = prompt.getId();
                    shown.push(promptId);
                    await prompt.run();
                }

                await drainExtensionPrompts(shown, { markCompletedOnEmpty: true });
            } finally {
                completed = true;
                if (pendingExtensionQueue.length > 0) {
                    schedulePostCompletionDrain();
                }
            }
            return { shown };
        },
    };
}
