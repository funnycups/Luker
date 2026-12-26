/**
 * @jest-environment jsdom
 */

import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from './bookmarks/_mocks/script-exports.js';

import {
    persistOnboardingCompleted,
    SETTINGS_ONBOARDING_IDS,
} from '../public/scripts/lib/settings-onboarding-state.js';
import { createSettingsOnboardingController } from '../public/scripts/settings-onboarding.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });
globalThis.CSS ??= { supports: () => false, escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
const require = createRequire(import.meta.url);
jest.unstable_mockModule('fflate', () => require('fflate'));

const EXTRA_SCRIPT_EXPORTS = [
    'completeOnboardingPrompt',
    'getPerformanceWatchdog',
    'handleBeforeUnload',
    'isChatTransitionInProgress',
    'isRunningInLukerAndroidApp',
    'isRunningInLukerHarmonyApp',
    'listPresetDocuments',
    'maybeApplyCharacterBoundPreset',
    'readPresetDocument',
    'registerStartupOnboardingPrompt',
    'shouldWarnBeforeUnload',
    'syncAfterBatchLorebooksMutated',
    'wasFirstRunAtBoot',
    'whenFirstRunOnboardingDone',
];

let firstRunAtBootFlag = false;
const wasFirstRunAtBootSpy = jest.fn(() => firstRunAtBootFlag);
const registerStartupOnboardingPromptSpy = jest.fn((spec) => () => spec);
const completeOnboardingPromptSpy = jest.fn(async (id) => ({ ok: true, persisted: true, id }));

function installJQuery() {
    function jQuery(target) {
        if (typeof target === 'function') return undefined;
        const api = {
            length: 0,
            on: () => api,
            off: () => api,
            prop: () => api,
            toggle: () => api,
            toggleClass: () => api,
            children: () => ({ filter: () => ({ length: 0 }) }),
        };
        return api;
    }
    jQuery.fn = {};
    jQuery.escapeSelector = (s) => String(s ?? '');
    globalThis.$ = jQuery;
    globalThis.jQuery = jQuery;
}
installJQuery();

jest.unstable_mockModule('../public/script.js', () => ({
    ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
    CONNECT_API_MAP: {},
    EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
    animation_duration: 0,
    characters: [{ avatar: 'Alice.png', data: { extensions: {} } }],
    this_chid: 0,
    chat: [],
    chat_metadata: {},
    event_types: {},
    eventSource: { on: () => {}, off: () => {}, once: () => {}, emit: async () => {}, makeFirst: () => {} },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    extension_prompts: {},
    getRequestHeaders: () => ({}),
    main_api: 'openai',
    max_context: 4096,
    online_status: 'no_connection',
    saveSettings: async () => ({ ok: true }),
    saveSettingsDebounced: () => {},
    wasFirstRunAtBoot: wasFirstRunAtBootSpy,
    registerStartupOnboardingPrompt: registerStartupOnboardingPromptSpy,
    completeOnboardingPrompt: completeOnboardingPromptSpy,
}));

const trackedIntervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    trackedIntervals.push(handle);
    return handle;
};

await import('../public/scripts/RossAscends-mods.js');
const { getContext } = await import('../public/scripts/st-context.js');
await import('../public/scripts/lukerContext.js');

globalThis.setInterval = realSetInterval;
for (const handle of trackedIntervals) {
    handle?.unref?.();
    clearInterval(handle);
}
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
    };
}

function makeControllerHarness(overrides = {}) {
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

    const notifEnv = {
        supported: false,
        kind: 'unsupported',
        browserPermission: null,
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

    const controller = createSettingsOnboardingController({
        getPowerUser: () => powerUser,
        getNotificationEnvironment: () => notifEnv,
        ensureMessageNotificationPermission: jest.fn(async () => true),
        applyMessageNotificationPreference: jest.fn(async () => ({ savePromise: Promise.resolve() })),
        applyMobileKeepAliveChoice: jest.fn(async () => ({ pipFallbackToast: false, savePromise: Promise.resolve() })),
        isMobile: () => Boolean(overrides.isMobile),
        hasNativeKeepAliveBridge: () => Boolean(overrides.hasNativeKeepAliveBridge),
        isKeepAliveSupported: () => Boolean(overrides.isKeepAliveSupported),
        getKeepAlivePlatform: () => overrides.keepAlivePlatform || 'unsupported',
        getAvailableWebModes: () => overrides.availableWebModes || { pip: false, audio: false },
        primePipKeepAlive: jest.fn(),
        releasePipKeepAlive: jest.fn(),
        setKeepAliveMode: jest.fn(async (mode) => mode),
        getDeviceStorage: () => overrides.deviceStorage || makeMemoryStorage(),
        host: document.body,
        win,
    });

    return { controller, powerUser, toastr };
}

afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    localStorage.clear();
    jest.restoreAllMocks();
});

describe('SETTINGS_ONBOARDING_IDS & persistOnboardingCompleted', () => {
    test('exposes WORKBENCH_QUICK_SETUP and includes it in ALL_V1_IDS', () => {
        expect(SETTINGS_ONBOARDING_IDS.WORKBENCH_QUICK_SETUP).toBe('workbench_quick_setup');
        expect(SETTINGS_ONBOARDING_IDS.ALL_V1_IDS).toContain('workbench_quick_setup');
        expect(SETTINGS_ONBOARDING_IDS.ALL_V1_IDS).toContain(SETTINGS_ONBOARDING_IDS.MESSAGE_NOTIFICATION);
    });

    test('marks ID completed, awaits saveSettings, and returns persisted result on success', async () => {
        const powerUser = { luker_onboarding_completed: ['message_notification'] };
        const saveSettings = jest.fn(async (_loop, options) => {
            options?.onSaved?.();
            return { ok: true, status: 'saved' };
        });

        const result = await persistOnboardingCompleted({
            getPowerUser: () => powerUser,
            id: SETTINGS_ONBOARDING_IDS.WORKBENCH_QUICK_SETUP,
            saveSettings,
        });

        expect(result).toEqual({ ok: true, persisted: true });
        expect(powerUser.luker_onboarding_completed).toEqual([
            'message_notification',
            'workbench_quick_setup',
        ]);
        expect(saveSettings).toHaveBeenCalledTimes(1);
    });

    test('keeps completion without rolling back when saveSettings returns status: deferred', async () => {
        const powerUser = { luker_onboarding_completed: [] };
        const saveSettings = jest.fn(async () => ({ ok: false, status: 'deferred', reason: 'not_ready' }));

        const result = await persistOnboardingCompleted({
            getPowerUser: () => powerUser,
            id: 'workbench_quick_setup',
            saveSettings,
        });

        expect(result).toEqual({ ok: true, persisted: false });
        expect(powerUser.luker_onboarding_completed).toEqual(['workbench_quick_setup']);
    });

    test('rolls back only newly added ID when saveSettings returns { ok: false }', async () => {
        const powerUser = { luker_onboarding_completed: ['message_notification'] };
        const saveSettings = jest.fn(async () => ({ ok: false, status: 'failed', error: 'disk full' }));

        await expect(persistOnboardingCompleted({
            getPowerUser: () => powerUser,
            id: 'workbench_quick_setup',
            saveSettings,
        })).rejects.toThrow(/disk full/);

        expect(powerUser.luker_onboarding_completed).toEqual(['message_notification']);
    });

    test('rolls back newly added ID without clobbering concurrent siblings when saveSettings throws', async () => {
        const powerUser = { luker_onboarding_completed: [] };
        const saveSettings = jest.fn(async () => {
            powerUser.luker_onboarding_completed.push('mobile_keep_alive:ios');
            throw new Error('HTTP 503');
        });

        await expect(persistOnboardingCompleted({
            getPowerUser: () => powerUser,
            id: 'workbench_quick_setup',
            saveSettings,
        })).rejects.toThrow('HTTP 503');

        expect(powerUser.luker_onboarding_completed).toEqual(['mobile_keep_alive:ios']);
    });

    test('preserves already-completed ID if save fails on repeat call and avoids saving invalid inputs', async () => {
        const powerUser = { luker_onboarding_completed: ['workbench_quick_setup'] };
        const failingSave = jest.fn(async () => ({ ok: false, status: 'failed', error: 'offline' }));

        await expect(persistOnboardingCompleted({
            getPowerUser: () => powerUser,
            id: 'workbench_quick_setup',
            saveSettings: failingSave,
        })).rejects.toThrow('offline');
        expect(powerUser.luker_onboarding_completed).toEqual(['workbench_quick_setup']);

        const unusedSave = jest.fn();
        expect(await persistOnboardingCompleted({
            getPowerUser: () => null,
            id: 'workbench_quick_setup',
            saveSettings: unusedSave,
        })).toEqual({ ok: false, persisted: false });
        expect(await persistOnboardingCompleted({
            getPowerUser: () => powerUser,
            id: '   ',
            saveSettings: unusedSave,
        })).toEqual({ ok: false, persisted: false });
        expect(unusedSave).not.toHaveBeenCalled();
    });
});

describe('controller.registerPrompt before runStartupOnboarding()', () => {
    test('executes registered prompts sequentially strictly after built-in prompts', async () => {
        const events = [];
        const { controller } = makeControllerHarness({
            notificationEnv: { supported: true, kind: 'browser', browserPermission: 'default' },
        });

        let activePrompts = 0;
        let maxConcurrent = 0;

        controller.registerPrompt({
            id: 'ext_skipped',
            shouldPrompt: () => {
                events.push('ext_skipped:check');
                return false;
            },
            run: async () => {
                events.push('ext_skipped:run');
            },
        });

        controller.registerPrompt({
            id: 'ext_first',
            shouldPrompt: () => true,
            run: async () => {
                expect(document.querySelector('dialog.popup.lw-onb-dialog')).toBeNull();
                activePrompts += 1;
                maxConcurrent = Math.max(maxConcurrent, activePrompts);
                events.push('ext_first:start');
                await Promise.resolve();
                events.push('ext_first:end');
                activePrompts -= 1;
            },
        });

        controller.registerPrompt({
            id: 'ext_second',
            shouldPrompt: () => true,
            run: async () => {
                activePrompts += 1;
                maxConcurrent = Math.max(maxConcurrent, activePrompts);
                events.push('ext_second:start');
                await Promise.resolve();
                events.push('ext_second:end');
                activePrompts -= 1;
            },
        });

        const runPromise = controller.runStartupOnboarding();

        const dialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        expect(events).toEqual([]);
        /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-ghost')).click();

        const result = await runPromise;
        expect(maxConcurrent).toBe(1);
        expect(events).toEqual([
            'ext_skipped:check',
            'ext_first:start',
            'ext_first:end',
            'ext_second:start',
            'ext_second:end',
        ]);
        expect(result.shown).toEqual([
            'message_notification',
            'ext_first',
            'ext_second',
        ]);
    });

    test('deduplicates by id, supports unregister removal and re-registration, and validates descriptors', async () => {
        const { controller } = makeControllerHarness();
        expect(() => controller.registerPrompt(null)).toThrow(TypeError);
        expect(() => controller.registerPrompt({ id: ' ', shouldPrompt: () => true, run: async () => {} })).toThrow(TypeError);
        expect(() => controller.registerPrompt({ id: 'x', shouldPrompt: null, run: async () => {} })).toThrow(TypeError);
        expect(() => controller.registerPrompt({ id: 'x', shouldPrompt: () => true, run: null })).toThrow(TypeError);

        const ran = [];
        const unregA = controller.registerPrompt({
            id: 'ext_dedup',
            shouldPrompt: () => true,
            run: async () => { ran.push('first'); },
        });
        const unregDup = controller.registerPrompt({
            id: 'ext_dedup',
            shouldPrompt: () => true,
            run: async () => { ran.push('duplicate'); },
        });

        // Duplicate unregister is a no-op and must not cancel the original registration
        unregDup();

        const unregRemoved = controller.registerPrompt({
            id: 'ext_removed',
            shouldPrompt: () => true,
            run: async () => { ran.push('removed'); },
        });
        unregRemoved();

        // Re-registering after unregister is accepted
        controller.registerPrompt({
            id: 'ext_removed',
            shouldPrompt: () => true,
            run: async () => { ran.push('re-added'); },
        });

        // Unregistering original removes it completely
        const unregB = controller.registerPrompt({
            id: 'ext_cancelled',
            shouldPrompt: () => true,
            run: async () => { ran.push('cancelled'); },
        });
        unregB();

        const result = await controller.runStartupOnboarding();
        expect(ran).toEqual(['first', 're-added']);
        expect(result.shown).toEqual(['ext_dedup', 'ext_removed']);

        // Unregister after completion is safe
        unregA();
    });

    test('isolates throwing shouldPrompt or run via console.error so subsequent prompts still execute', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const { controller } = makeControllerHarness();
        const ran = [];

        controller.registerPrompt({
            id: 'bad_check',
            shouldPrompt: () => { throw new Error('check failed'); },
            run: async () => { ran.push('bad_check'); },
        });
        controller.registerPrompt({
            id: 'bad_run',
            shouldPrompt: () => true,
            run: async () => { throw new Error('run exploded'); },
        });
        controller.registerPrompt({
            id: 'good_after',
            shouldPrompt: () => true,
            run: async () => { ran.push('good_after'); },
        });

        const result = await controller.runStartupOnboarding();
        expect(errSpy).toHaveBeenCalledTimes(2);
        expect(ran).toEqual(['good_after']);
        expect(result.shown).toEqual(['bad_run', 'good_after']);
    });
});

describe('controller.registerPrompt while in-flight or after completion', () => {
    test('registers while waitForPrerequisites is pending and executes strictly after built-in prompts', async () => {
        let releaseGate;
        const gate = new Promise((resolve) => { releaseGate = resolve; });
        const events = [];

        const { controller } = makeControllerHarness({
            notificationEnv: { supported: true, kind: 'browser', browserPermission: 'default' },
        });

        const runPromise = controller.runStartupOnboarding({
            waitForPrerequisites: () => gate,
        });

        controller.registerPrompt({
            id: 'workbench_quick_setup',
            shouldPrompt: () => true,
            run: async () => {
                events.push('workbench:start');
                expect(document.querySelector('dialog.popup.lw-onb-dialog')).toBeNull();
                events.push('workbench:end');
            },
        });

        await flushMicrotasks();
        expect(events).toEqual([]);

        releaseGate();
        const dialog = await waitForSelector('dialog.popup.lw-onb-dialog');
        expect(events).toEqual([]);
        /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-ghost')).click();

        const result = await runPromise;
        expect(events).toEqual(['workbench:start', 'workbench:end']);
        expect(result.shown).toEqual(['message_notification', 'workbench_quick_setup']);
    });

    test('registers while a built-in prompt modal is open and waits until it closes', async () => {
        const events = [];
        const { controller } = makeControllerHarness({
            notificationEnv: { supported: true, kind: 'browser', browserPermission: 'default' },
        });

        const runPromise = controller.runStartupOnboarding();
        const dialog = await waitForSelector('dialog.popup.lw-onb-dialog');

        controller.registerPrompt({
            id: 'late_during_builtin',
            shouldPrompt: () => true,
            run: async () => {
                events.push('late:run');
                expect(document.querySelector('dialog.popup.lw-onb-dialog')).toBeNull();
            },
        });

        await flushMicrotasks();
        expect(events).toEqual([]);

        /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-ghost')).click();
        const result = await runPromise;
        expect(events).toEqual(['late:run']);
        expect(result.shown).toEqual(['message_notification', 'late_during_builtin']);
    });

    test('registers while an earlier extension prompt is in-flight, respects unregister, and never overlaps', async () => {
        let resolveFirst;
        const events = [];
        const { controller } = makeControllerHarness();

        controller.registerPrompt({
            id: 'first_ext',
            shouldPrompt: () => true,
            run: async () => {
                events.push('first:open');
                await new Promise((resolve) => { resolveFirst = resolve; });
                events.push('first:close');
            },
        });

        const runPromise = controller.runStartupOnboarding();
        await flushMicrotasks();
        expect(events).toEqual(['first:open']);

        const unregCancelled = controller.registerPrompt({
            id: 'cancelled_mid_flight',
            shouldPrompt: () => true,
            run: async () => { events.push('cancelled:run'); },
        });
        controller.registerPrompt({
            id: 'queued_mid_flight',
            shouldPrompt: () => true,
            run: async () => { events.push('queued:run'); },
        });
        unregCancelled();

        await flushMicrotasks();
        expect(events).toEqual(['first:open']);

        resolveFirst();
        const result = await runPromise;
        expect(events).toEqual(['first:open', 'first:close', 'queued:run']);
        expect(result.shown).toEqual(['first_ext', 'queued_mid_flight']);
    });

    test('registers after runStartupOnboarding() completed: schedules asynchronously, checks shouldPrompt, serializes, and supports unregister', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const { controller } = makeControllerHarness();
        const initial = await controller.runStartupOnboarding();
        expect(initial.shown).toEqual([]);

        const events = [];
        let resolveFirstLate;

        controller.registerPrompt({
            id: 'late_skip',
            shouldPrompt: () => {
                events.push('late_skip:check');
                return false;
            },
            run: async () => {
                events.push('late_skip:run');
            },
        });

        controller.registerPrompt({
            id: 'late_first',
            shouldPrompt: () => true,
            run: async () => {
                events.push('late_first:open');
                await new Promise((resolve) => { resolveFirstLate = resolve; });
                events.push('late_first:close');
            },
        });

        const unregImmediate = controller.registerPrompt({
            id: 'late_unreg_sync',
            shouldPrompt: () => true,
            run: async () => { events.push('late_unreg_sync:run'); },
        });
        unregImmediate();

        controller.registerPrompt({
            id: 'late_throwing',
            shouldPrompt: () => true,
            run: async () => {
                events.push('late_throwing:run');
                throw new Error('late boom');
            },
        });

        controller.registerPrompt({
            id: 'late_after_throw',
            shouldPrompt: () => true,
            run: async () => {
                events.push('late_after_throw:run');
            },
        });

        // Must be scheduled asynchronously rather than synchronously inside registerPrompt
        expect(events).toEqual([]);

        await flushMicrotasks();
        expect(events).toEqual(['late_skip:check', 'late_first:open']);

        // Register another prompt while late_first is still open — must wait until late_first finishes
        controller.registerPrompt({
            id: 'late_while_open',
            shouldPrompt: () => true,
            run: async () => {
                events.push('late_while_open:run');
            },
        });
        await flushMicrotasks();
        expect(events).toEqual(['late_skip:check', 'late_first:open']);

        resolveFirstLate();
        await flushMicrotasks();

        expect(events).toEqual([
            'late_skip:check',
            'late_first:open',
            'late_first:close',
            'late_throwing:run',
            'late_after_throw:run',
            'late_while_open:run',
        ]);
        expect(errSpy).toHaveBeenCalledTimes(1);
    });
});

describe('Layer 2 (lukerContext) and Layer 3 (getContext()) onboarding API wiring', () => {
    test('exposes wasFirstRunAtBoot, registerStartupOnboardingPrompt, and completeOnboardingPrompt identically across lukerContext and getContext()', async () => {
        const ctx = getContext();
        const l2 = globalThis.lukerContext;

        expect(ctx.wasFirstRunAtBoot).toBe(wasFirstRunAtBootSpy);
        expect(ctx.registerStartupOnboardingPrompt).toBe(registerStartupOnboardingPromptSpy);
        expect(ctx.completeOnboardingPrompt).toBe(completeOnboardingPromptSpy);

        expect(l2.wasFirstRunAtBoot).toBe(ctx.wasFirstRunAtBoot);
        expect(l2.registerStartupOnboardingPrompt).toBe(ctx.registerStartupOnboardingPrompt);
        expect(l2.completeOnboardingPrompt).toBe(ctx.completeOnboardingPrompt);

        firstRunAtBootFlag = false;
        expect(ctx.wasFirstRunAtBoot()).toBe(false);
        firstRunAtBootFlag = true;
        expect(l2.wasFirstRunAtBoot()).toBe(true);

        const spec = { id: 'plugin_welcome', shouldPrompt: () => true, run: async () => {} };
        const unregister = ctx.registerStartupOnboardingPrompt(spec);
        expect(registerStartupOnboardingPromptSpy).toHaveBeenCalledWith(spec);
        expect(typeof unregister).toBe('function');

        await expect(ctx.completeOnboardingPrompt('plugin_welcome')).resolves.toEqual({
            ok: true,
            persisted: true,
            id: 'plugin_welcome',
        });
    });
});
