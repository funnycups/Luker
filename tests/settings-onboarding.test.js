/**
 * @jest-environment jsdom
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
    NOTIFICATION_PERMISSION_STORAGE_KEY,
    SETTINGS_ONBOARDING_IDS,
    markOnboardingCompleted,
} from '../public/scripts/lib/settings-onboarding-state.js';
import { createSettingsOnboardingController } from '../public/scripts/settings-onboarding.js';

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitForSelector(selector, root = document, attempts = 30) {
    for (let i = 0; i < attempts; i++) {
        const found = root.querySelector(selector);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out waiting for selector: ${selector}`);
}

function makeMemoryStorage() {
    const map = new Map();
    return {
        getItem: jest.fn((key) => (map.has(key) ? map.get(key) : null)),
        setItem: jest.fn((key, value) => { map.set(key, String(value)); }),
        removeItem: jest.fn((key) => { map.delete(key); }),
        _map: map,
    };
}

function makeHarness(overrides = {}) {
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

    const deviceStorage = overrides.deviceStorage || makeMemoryStorage();
    let notifEnv = {
        supported: true,
        kind: 'browser',
        browserPermission: 'default',
        ...(overrides.notificationEnv || {}),
    };

    const toastr = {
        success: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
    };
    const win = {
        document,
        toastr,
        ...(overrides.win || {}),
    };

    const applyMessageNotificationPreference = overrides.applyMessageNotificationPreference || jest.fn(async ({
        enabled,
        detailMode,
        markCompleted = true,
        onPersistSuccess = null,
    }) => {
        powerUser.message_complete_notification = Boolean(enabled);
        if (detailMode !== undefined) {
            powerUser.message_complete_notification_detail_mode = detailMode;
        }
        if (markCompleted) {
            markOnboardingCompleted(powerUser, SETTINGS_ONBOARDING_IDS.MESSAGE_NOTIFICATION);
        }
        const savePromise = Promise.resolve().then(() => {
            onPersistSuccess?.();
        });
        return { savePromise };
    });

    const applyMobileKeepAliveChoice = overrides.applyMobileKeepAliveChoice || jest.fn(async ({
        platform,
        choice,
        markCompleted = true,
        onPersistSuccess = null,
    }) => {
        if (platform === 'android') powerUser.luker_mobile_keep_alive_android_enabled = choice === 'android';
        if (platform === 'ios') powerUser.luker_mobile_keep_alive_ios_enabled = choice === 'ios';
        if (platform === 'harmony') powerUser.luker_mobile_keep_alive_harmony_enabled = choice === 'harmony';
        if (platform === 'web') {
            powerUser.luker_mobile_keep_alive_web_pip_enabled = choice === 'pip';
            powerUser.luker_mobile_keep_alive_web_audio_enabled = choice === 'audio';
        }
        if (markCompleted) {
            markOnboardingCompleted(powerUser, SETTINGS_ONBOARDING_IDS.mobileKeepAliveId(platform));
        }
        const savePromise = Promise.resolve().then(() => {
            onPersistSuccess?.();
        });
        return { pipFallbackToast: false, savePromise };
    });

    const ensureMessageNotificationPermission = overrides.ensureMessageNotificationPermission || jest.fn(async () => {
        if (notifEnv.kind === 'browser') {
            notifEnv = { ...notifEnv, browserPermission: 'granted' };
        }
        return true;
    });

    const primePipKeepAlive = overrides.primePipKeepAlive || jest.fn();
    const releasePipKeepAlive = overrides.releasePipKeepAlive || jest.fn();
    const setKeepAliveMode = overrides.setKeepAliveMode || jest.fn(async (mode) => mode);

    const controller = createSettingsOnboardingController({
        getPowerUser: () => powerUser,
        getNotificationEnvironment: () => notifEnv,
        ensureMessageNotificationPermission,
        applyMessageNotificationPreference,
        applyMobileKeepAliveChoice,
        isMobile: () => Boolean(overrides.isMobile),
        hasNativeKeepAliveBridge: () => Boolean(overrides.hasNativeKeepAliveBridge),
        isKeepAliveSupported: () => overrides.isKeepAliveSupported !== false,
        getKeepAlivePlatform: () => overrides.keepAlivePlatform || 'unsupported',
        getAvailableWebModes: () => overrides.availableWebModes || { pip: false, audio: false },
        primePipKeepAlive,
        releasePipKeepAlive,
        setKeepAliveMode,
        getDeviceStorage: () => deviceStorage,
        host: document.body,
        win,
    });

    return {
        controller,
        powerUser,
        deviceStorage,
        toastr,
        setNotifEnv: (next) => { notifEnv = { ...notifEnv, ...next }; },
        ensureMessageNotificationPermission,
        applyMessageNotificationPreference,
        applyMobileKeepAliveChoice,
        primePipKeepAlive,
        releasePipKeepAlive,
        setKeepAliveMode,
    };
}

afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    localStorage.clear();
});

describe('Prompt 1: message_notification', () => {
    test('prompts on desktop browser with content preselected, requests permission, persists, and does not show Prompt 2 on same boot', async () => {
        const h = makeHarness();
        const runPromise = h.controller.runStartupOnboarding();

        const dialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        expect(dialog.textContent).not.toMatch(/;/);
        expect(dialog.textContent).not.toMatch(/\([^)]*\)/);
        const radios = Array.from(dialog.querySelectorAll('[role="radio"]'));
        expect(radios.map((el) => el.dataset.value)).toEqual(['content', 'status', 'off']);
        expect(radios[0].getAttribute('aria-checked')).toBe('true');

        // Select status mode and confirm
        /** @type {HTMLButtonElement} */ (radios[1]).click();
        /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary')).click();

        const result = await runPromise;
        await flushMicrotasks();
        expect(result.shown).toEqual(['message_notification']);
        expect(h.ensureMessageNotificationPermission).toHaveBeenCalledTimes(1);
        expect(h.applyMessageNotificationPreference).toHaveBeenCalledWith(expect.objectContaining({
            enabled: true,
            detailMode: 'status',
            markCompleted: true,
            persistMode: 'background',
            onPersistSuccess: expect.any(Function),
            onPersistError: expect.any(Function),
        }));
        expect(h.powerUser.message_complete_notification).toBe(true);
        expect(h.powerUser.message_complete_notification_detail_mode).toBe('status');
        expect(h.powerUser.luker_onboarding_completed).toContain('message_notification');
        expect(document.querySelector('dialog.popup.lw-onb-dialog')).toBeNull();
        expect(h.toastr.success).toHaveBeenCalledWith('Notification settings saved.');
    });

    test('confirming off closes modal immediately, saves in background without requesting permission, and toasts on save', async () => {
        let completeSave;
        const h = makeHarness({
            applyMessageNotificationPreference: jest.fn(async ({ enabled, markCompleted, onPersistSuccess }) => {
                h.powerUser.message_complete_notification = Boolean(enabled);
                if (markCompleted) {
                    markOnboardingCompleted(h.powerUser, SETTINGS_ONBOARDING_IDS.MESSAGE_NOTIFICATION);
                }
                const savePromise = new Promise((resolve) => {
                    completeSave = () => {
                        onPersistSuccess?.();
                        resolve();
                    };
                });
                return { savePromise };
            }),
        });
        const runPromise = h.controller.runStartupOnboarding();

        const dialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        /** @type {HTMLButtonElement} */ (dialog.querySelector('[data-value="off"]')).click();
        /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary')).click();

        const result = await runPromise;
        expect(result.shown).toEqual(['message_notification']);
        expect(document.querySelector('dialog.popup.lw-onb-dialog')).toBeNull();
        expect(h.ensureMessageNotificationPermission).not.toHaveBeenCalled();
        expect(h.applyMessageNotificationPreference).toHaveBeenCalledWith(expect.objectContaining({
            enabled: false,
            markCompleted: true,
            persistMode: 'background',
            onPersistSuccess: expect.any(Function),
            onPersistError: expect.any(Function),
        }));
        expect(h.powerUser.luker_onboarding_completed).toContain('message_notification');
        expect(h.toastr.success).not.toHaveBeenCalled();

        completeSave();
        await flushMicrotasks();
        expect(h.toastr.success).toHaveBeenCalledWith('Notification settings saved.');
    });

    test('Decide later does not mark completed so next boot prompts again', async () => {
        const sharedPowerUser = { luker_onboarding_completed: [] };
        const h1 = makeHarness({ powerUser: sharedPowerUser });
        const p1 = h1.controller.runStartupOnboarding();
        const d1 = await waitForSelector('dialog.popup.lw-onb-dialog');
        /** @type {HTMLButtonElement} */ (d1.querySelector('button.popup-btn.is-ghost')).click();
        await p1;

        expect(h1.powerUser.luker_onboarding_completed).toEqual([]);

        const h2 = makeHarness({ powerUser: h1.powerUser });
        const p2 = h2.controller.runStartupOnboarding();
        const d2 = await waitForSelector('dialog.popup.lw-onb-dialog');
        expect(d2).not.toBeNull();
        /** @type {HTMLButtonElement} */ (d2.querySelector('button.popup-btn.is-ghost')).click();
        await p2;
    });

    test('keeps modal open with inline callout when permission is denied, and toasts error when background save fails', async () => {
        let allowPermission = false;
        const h = makeHarness({
            ensureMessageNotificationPermission: jest.fn(async () => allowPermission),
            applyMessageNotificationPreference: jest.fn(async ({ onPersistError }) => {
                const savePromise = Promise.resolve().then(() => {
                    onPersistError?.(new Error('HTTP 500 write failed'));
                });
                return { savePromise };
            }),
        });
        const runPromise = h.controller.runStartupOnboarding();

        const dialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        const confirmBtn = /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary'));

        // First attempt: permission denied -> stays open in modal with inline callout
        confirmBtn.click();
        await flushMicrotasks();
        expect(h.applyMessageNotificationPreference).not.toHaveBeenCalled();
        expect(dialog.querySelector('.lw-onb-callout.is-danger')?.textContent).toContain('permission');

        // Second attempt: permission granted -> modal closes immediately, background save failure surfaces via error toast
        allowPermission = true;
        confirmBtn.click();
        await runPromise;
        await flushMicrotasks();
        expect(h.applyMessageNotificationPreference).toHaveBeenCalledTimes(1);
        expect(document.querySelector('dialog.popup.lw-onb-dialog')).toBeNull();
        expect(h.toastr.error).toHaveBeenCalledWith('HTTP 500 write failed', 'Failed to update notification settings.');
    });

    test('auto-skips when already completed, already enabled, unsupported (HarmonyOS/HTTP), or browser denied (Review Focus #4)', async () => {
        const cases = [
            { powerUser: { luker_onboarding_completed: ['message_notification'] } },
            { powerUser: { message_complete_notification: true }, notificationEnv: { supported: true, kind: 'browser', browserPermission: 'granted' } },
            { notificationEnv: { supported: false, kind: 'unsupported', browserPermission: null } },
            { notificationEnv: { supported: true, kind: 'browser', browserPermission: 'denied' } },
        ];
        for (const cfg of cases) {
            const h = makeHarness(cfg);
            const result = await h.controller.runStartupOnboarding();
            expect(result.shown).toEqual([]);
        }
    });

    test('supports Android bridge and records iOS handled marker on enable', async () => {
        const hAndroid = makeHarness({
            notificationEnv: { supported: true, kind: 'android', browserPermission: null },
        });
        const pAndroid = hAndroid.controller.runStartupOnboarding();
        const dAndroid = await waitForSelector('dialog.popup.lw-onb-dialog');
        /** @type {HTMLButtonElement} */ (dAndroid.querySelector('button.popup-btn.is-primary')).click();
        await pAndroid;
        expect(hAndroid.powerUser.message_complete_notification).toBe(true);

        const hIos = makeHarness({
            notificationEnv: { supported: true, kind: 'ios', browserPermission: null },
        });
        const pIos = hIos.controller.runStartupOnboarding();
        const dIos = await waitForSelector('dialog.popup.lw-onb-dialog');
        /** @type {HTMLButtonElement} */ (dIos.querySelector('button.popup-btn.is-primary')).click();
        await pIos;
        expect(hIos.deviceStorage.setItem).toHaveBeenCalledWith(NOTIFICATION_PERMISSION_STORAGE_KEY, 'handled');
    });
});

describe('Prompt 2: message_notification_permission', () => {
    test('prompts on a new browser device when notifications are already enabled on account and grants permission', async () => {
        const h = makeHarness({
            powerUser: {
                message_complete_notification: true,
                luker_onboarding_completed: ['message_notification'],
            },
            notificationEnv: { supported: true, kind: 'browser', browserPermission: 'default' },
        });

        const runPromise = h.controller.runStartupOnboarding();
        const dialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        expect(dialog.querySelectorAll('[role="radio"]')).toHaveLength(0);

        /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary')).click();
        const result = await runPromise;

        expect(result.shown).toEqual(['message_notification_permission']);
        expect(h.ensureMessageNotificationPermission).toHaveBeenCalledTimes(1);
        expect(h.toastr.success).toHaveBeenCalledTimes(1);
    });

    test('shows inline callout when browser denies or dismisses permission prompt', async () => {
        let nextPerm = 'default';
        const h = makeHarness({
            powerUser: { message_complete_notification: true },
            notificationEnv: { supported: true, kind: 'browser', browserPermission: 'default' },
            ensureMessageNotificationPermission: jest.fn(async () => {
                h.setNotifEnv({ browserPermission: nextPerm });
                return nextPerm === 'granted';
            }),
        });

        const runPromise = h.controller.runStartupOnboarding();
        const dialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        const primaryBtn = /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary'));

        // Still default (user closed bubble)
        primaryBtn.click();
        await flushMicrotasks();
        expect(dialog.querySelector('.lw-onb-callout.is-danger')?.textContent).toContain('dismissed');

        // Denied
        nextPerm = 'denied';
        primaryBtn.click();
        await flushMicrotasks();
        expect(dialog.querySelector('.lw-onb-callout.is-danger')?.textContent).toContain('blocked');

        /** @type {HTMLButtonElement} */ (dialog.querySelector('.popup-head .popup-ibtn')).click();
        await runPromise;
    });

    test('Do not ask on this device writes dismissed to device storage and skips future boots while Close re-prompts', async () => {
        const storage = makeMemoryStorage();
        const h1 = makeHarness({
            powerUser: { message_complete_notification: true },
            deviceStorage: storage,
        });
        const p1 = h1.controller.runStartupOnboarding();
        const d1 = await waitForSelector('dialog.popup.lw-onb-dialog');
        // Header close does NOT write dismissed
        /** @type {HTMLButtonElement} */ (d1.querySelector('.popup-head .popup-ibtn')).click();
        await p1;
        expect(storage.getItem(NOTIFICATION_PERMISSION_STORAGE_KEY)).toBeNull();

        // Next boot prompts again -> click "Do not ask on this device"
        const h2 = makeHarness({
            powerUser: { message_complete_notification: true },
            deviceStorage: storage,
        });
        const p2 = h2.controller.runStartupOnboarding();
        const d2 = await waitForSelector('dialog.popup.lw-onb-dialog');
        /** @type {HTMLButtonElement} */ (d2.querySelector('button.popup-btn.is-ghost')).click();
        await p2;
        expect(storage.getItem(NOTIFICATION_PERMISSION_STORAGE_KEY)).toBe('dismissed');

        // Third boot skips
        const h3 = makeHarness({
            powerUser: { message_complete_notification: true },
            deviceStorage: storage,
        });
        const r3 = await h3.controller.runStartupOnboarding();
        expect(r3.shown).toEqual([]);
    });

    test('records iOS handled marker even when iOS denies permission so next launch does not loop (Review Focus #5)', async () => {
        const storage = makeMemoryStorage();
        const h1 = makeHarness({
            powerUser: { message_complete_notification: true },
            notificationEnv: { supported: true, kind: 'ios', browserPermission: null },
            ensureMessageNotificationPermission: jest.fn(async () => false),
            deviceStorage: storage,
        });

        const p1 = h1.controller.runStartupOnboarding();
        const d1 = await waitForSelector('dialog.popup.lw-onb-dialog');
        /** @type {HTMLButtonElement} */ (d1.querySelector('button.popup-btn.is-primary')).click();
        await flushMicrotasks();

        expect(storage.getItem(NOTIFICATION_PERMISSION_STORAGE_KEY)).toBe('handled');
        expect(d1.querySelector('.lw-onb-callout.is-danger')?.textContent).toContain('iOS');

        /** @type {HTMLButtonElement} */ (d1.querySelector('.popup-head .popup-ibtn')).click();
        await p1;

        const h2 = makeHarness({
            powerUser: { message_complete_notification: true },
            notificationEnv: { supported: true, kind: 'ios', browserPermission: null },
            deviceStorage: storage,
        });
        const r2 = await h2.controller.runStartupOnboarding();
        expect(r2.shown).toEqual([]);
    });

    test('skips Prompt 2 on Android bridge, HarmonyOS, insecure HTTP, or already granted/denied browser (Review Focus #4)', async () => {
        const envs = [
            { supported: true, kind: 'android', browserPermission: null },
            { supported: false, kind: 'unsupported', browserPermission: null },
            { supported: true, kind: 'browser', browserPermission: 'granted' },
            { supported: true, kind: 'browser', browserPermission: 'denied' },
        ];
        for (const notificationEnv of envs) {
            const h = makeHarness({
                powerUser: { message_complete_notification: true },
                notificationEnv,
            });
            const r = await h.controller.runStartupOnboarding();
            expect(r.shown).toEqual([]);
        }
    });
});

describe('Prompt 3: mobile_keep_alive', () => {
    test('never prompts on desktop', async () => {
        const h = makeHarness({
            powerUser: { luker_onboarding_completed: ['message_notification'] },
            isMobile: false,
            hasNativeKeepAliveBridge: false,
            keepAlivePlatform: 'web',
            availableWebModes: { pip: true, audio: true },
        });
        const result = await h.controller.runStartupOnboarding();
        expect(result.shown).toEqual([]);
    });

    test('prompts independently per mobile platform type and skips already-enabled platforms', async () => {
        // Android already completed, switching to iOS triggers iOS keep-alive only
        const hIos = makeHarness({
            powerUser: {
                luker_onboarding_completed: ['message_notification', 'mobile_keep_alive:android'],
                luker_mobile_keep_alive_android_enabled: true,
            },
            notificationEnv: { supported: false, kind: 'unsupported', browserPermission: null },
            isMobile: true,
            hasNativeKeepAliveBridge: true,
            keepAlivePlatform: 'ios',
        });
        const pIos = hIos.controller.runStartupOnboarding();
        const dIos = await waitForSelector('dialog.popup.lw-onb-dialog');
        const radios = Array.from(dIos.querySelectorAll('[role="radio"]'));
        expect(radios.map((el) => el.dataset.value)).toEqual(['ios', 'off']);
        expect(radios[0].getAttribute('aria-checked')).toBe('true');
        /** @type {HTMLButtonElement} */ (dIos.querySelector('button.popup-btn.is-primary')).click();
        const rIos = await pIos;
        await flushMicrotasks();

        expect(rIos.shown).toEqual(['mobile_keep_alive:ios']);
        expect(hIos.powerUser.luker_mobile_keep_alive_ios_enabled).toBe(true);
        expect(hIos.powerUser.luker_onboarding_completed).toContain('mobile_keep_alive:ios');
        expect(hIos.applyMobileKeepAliveChoice).toHaveBeenCalledWith(expect.objectContaining({
            platform: 'ios',
            choice: 'ios',
            markCompleted: true,
            persistMode: 'background',
            onPersistSuccess: expect.any(Function),
            onPersistError: expect.any(Function),
        }));
        expect(hIos.toastr.success).toHaveBeenCalledWith('Background keep-alive settings saved.');

        // Already enabled HarmonyOS auto-skips even if ID is absent from luker_onboarding_completed
        const hHarmony = makeHarness({
            powerUser: {
                luker_onboarding_completed: ['message_notification'],
                luker_mobile_keep_alive_harmony_enabled: true,
            },
            notificationEnv: { supported: false, kind: 'unsupported', browserPermission: null },
            isMobile: true,
            hasNativeKeepAliveBridge: true,
            keepAlivePlatform: 'harmony',
        });
        expect((await hHarmony.controller.runStartupOnboarding()).shown).toEqual([]);
    });

    test('mobile web with PiP and Audio primes PiP on tap and triggers setKeepAliveMode("pip") synchronously on Confirm (Review Focus #1)', async () => {
        const order = [];
        const pipPromise = Promise.resolve('pip');
        const setKeepAliveMode = jest.fn((mode) => {
            order.push(`setKeepAliveMode:${mode}`);
            return pipPromise;
        });
        const applyMobileKeepAliveChoice = jest.fn(async ({ platform, choice, pipAttempt }) => {
            order.push(`apply:${platform}:${choice}:${pipAttempt === pipPromise}`);
            return { pipFallbackToast: false };
        });

        const h = makeHarness({
            powerUser: { luker_onboarding_completed: ['message_notification'] },
            notificationEnv: { supported: false, kind: 'unsupported', browserPermission: null },
            isMobile: true,
            keepAlivePlatform: 'web',
            availableWebModes: { pip: true, audio: true },
            setKeepAliveMode,
            applyMobileKeepAliveChoice,
        });

        const runPromise = h.controller.runStartupOnboarding();
        const dialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        const radios = Array.from(dialog.querySelectorAll('[role="radio"]'));
        expect(radios.map((el) => el.dataset.value)).toEqual(['pip', 'audio', 'off']);
        expect(radios[0].getAttribute('aria-checked')).toBe('true');

        // Tapping a card primes PiP inside a user gesture
        /** @type {HTMLButtonElement} */ (radios[0]).click();
        expect(h.primePipKeepAlive).toHaveBeenCalledTimes(1);

        // Confirm triggers setKeepAliveMode('pip') synchronously before microtasks yield
        Promise.resolve().then(() => { order.push('microtask'); });
        /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary')).click();
        order.push('after-click-sync');

        await runPromise;
        expect(order[0]).toBe('setKeepAliveMode:pip');
        expect(order[1]).toBe('apply:web:pip:true');
        expect(order[2]).toBe('after-click-sync');
        expect(order[3]).toBe('microtask');
    });

    test('mobile web Audio-only (iOS Home Screen web app) hides PiP and releases PiP on audio/off/dismiss', async () => {
        const h1 = makeHarness({
            powerUser: { luker_onboarding_completed: ['message_notification'] },
            notificationEnv: { supported: false, kind: 'unsupported', browserPermission: null },
            isMobile: true,
            keepAlivePlatform: 'web',
            availableWebModes: { pip: false, audio: true },
        });
        const p1 = h1.controller.runStartupOnboarding();
        const d1 = await waitForSelector('dialog.popup.lw-onb-dialog');
        const radios = Array.from(d1.querySelectorAll('[role="radio"]'));
        expect(radios.map((el) => el.dataset.value)).toEqual(['audio', 'off']);
        expect(radios[0].getAttribute('aria-checked')).toBe('true');
        expect(radios[0].textContent).toContain('Recommended');
        /** @type {HTMLButtonElement} */ (d1.querySelector('button.popup-btn.is-ghost')).click();
        await p1;
        expect(h1.releasePipKeepAlive).toHaveBeenCalledTimes(1);

        // No available web modes -> skip completely
        const hNone = makeHarness({
            powerUser: { luker_onboarding_completed: ['message_notification'] },
            notificationEnv: { supported: false, kind: 'unsupported', browserPermission: null },
            isMobile: true,
            keepAlivePlatform: 'web',
            availableWebModes: { pip: false, audio: false },
        });
        expect((await hNone.controller.runStartupOnboarding()).shown).toEqual([]);
    });

    test('shows inline danger callout when Android activation fails (Review Focus #5)', async () => {
        const h = makeHarness({
            powerUser: { luker_onboarding_completed: ['message_notification'] },
            notificationEnv: { supported: false, kind: 'unsupported', browserPermission: null },
            isMobile: true,
            hasNativeKeepAliveBridge: true,
            keepAlivePlatform: 'android',
            applyMobileKeepAliveChoice: jest.fn(async () => {
                throw new Error('Failed to enable Android background keep-alive.');
            }),
        });

        const runPromise = h.controller.runStartupOnboarding();
        const dialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary')).click();
        await flushMicrotasks();

        expect(dialog.querySelector('.lw-onb-callout.is-danger')?.textContent).toContain('Failed to enable Android background keep-alive.');
        /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-ghost')).click();
        await runPromise;
    });

    test('toasts error when mobile keep-alive background save fails after modal closes', async () => {
        const h = makeHarness({
            powerUser: { luker_onboarding_completed: ['message_notification'] },
            notificationEnv: { supported: false, kind: 'unsupported', browserPermission: null },
            isMobile: true,
            hasNativeKeepAliveBridge: true,
            keepAlivePlatform: 'harmony',
            applyMobileKeepAliveChoice: jest.fn(async ({ onPersistError }) => {
                const savePromise = Promise.resolve().then(() => {
                    onPersistError?.(new Error('HTTP 502 gateway'));
                });
                return { pipFallbackToast: false, savePromise };
            }),
        });

        const runPromise = h.controller.runStartupOnboarding();
        const dialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary')).click();
        await runPromise;
        await flushMicrotasks();

        expect(document.querySelector('dialog.popup.lw-onb-dialog')).toBeNull();
        expect(h.toastr.error).toHaveBeenCalledWith('HTTP 502 gateway', 'Failed to update background keep-alive.');
    });
});

describe('Queue sequencing, prerequisites, and re-entrancy', () => {
    test('runs Notification modal first and Mobile Keep-Alive modal second on first mobile boot', async () => {
        const h = makeHarness({
            isMobile: true,
            hasNativeKeepAliveBridge: true,
            keepAlivePlatform: 'android',
            notificationEnv: { supported: true, kind: 'android', browserPermission: null },
        });

        const runPromise = h.controller.runStartupOnboarding();

        // First modal: Notification
        const firstDialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        expect(firstDialog.getAttribute('aria-label')).toBe('Generation Complete Notification');
        /** @type {HTMLButtonElement} */ (firstDialog.querySelector('[data-value="content"]')).click();
        /** @type {HTMLButtonElement} */ (firstDialog.querySelector('button.popup-btn.is-primary')).click();

        // Wait for second modal: Mobile Keep-Alive
        await flushMicrotasks();
        const secondDialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        expect(secondDialog.getAttribute('aria-label')).toBe('Background keep-alive on mobile');
        /** @type {HTMLButtonElement} */ (secondDialog.querySelector('button.popup-btn.is-primary')).click();

        const result = await runPromise;
        expect(result.shown).toEqual(['message_notification', 'mobile_keep_alive:android']);
    });

    test('continues when waitForPrerequisites rejects and guards against duplicate runs', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const h = makeHarness();

        const firstRun = h.controller.runStartupOnboarding({
            waitForPrerequisites: async () => { throw new Error('gate exploded'); },
        });
        const duplicateRun = h.controller.runStartupOnboarding();

        const dialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-ghost')).click();

        const [r1, r2] = await Promise.all([firstRun, duplicateRun]);
        expect(r1.shown).toEqual(['message_notification']);
        expect(r2.shown).toEqual([]);
        expect(errSpy).toHaveBeenCalled();
        errSpy.mockRestore();
    });
});
