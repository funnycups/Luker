/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });
globalThis.CSS ??= { supports: () => false, escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
const require = createRequire(import.meta.url);
jest.unstable_mockModule('fflate', () => require('fflate'));

const EXTRA_SCRIPT_EXPORTS = [
    'completeOnboardingPrompt',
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

function installJQuery() {
    function jQuery(target) {
        if (typeof target === 'function') {
            return undefined;
        }
        const api = {
            val: () => api,
            attr: () => api,
            toggleClass: () => api,
            addClass: () => api,
            removeClass: () => api,
            prop: () => api,
            empty: () => api,
            append: () => api,
            trigger: () => api,
            on: () => api,
            off: () => api,
            show: () => api,
            hide: () => api,
            text: () => api,
            data: () => undefined,
            each: () => api,
            filter: () => api,
            find: () => api,
            length: 0,
        };
        return api;
    }
    jQuery.escapeSelector = (value) => String(value ?? '');
    globalThis.$ = jQuery;
    globalThis.jQuery = jQuery;
}

installJQuery();

jest.unstable_mockModule('../../public/script.js', () => ({
    ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
    CONNECT_API_MAP: {},
    EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
    animation_duration: 0,
    characters: [{ avatar: 'Alice.png', data: { extensions: {} } }],
    this_chid: 0,
    chat: [],
    chat_metadata: {},
    event_types: {
        SECRET_WRITTEN: 'secret_written',
        SECRET_DELETED: 'secret_deleted',
        SECRET_ROTATED: 'secret_rotated',
        SECRET_EDITED: 'secret_edited',
    },
    eventSource: {
        on: jest.fn(),
        off: jest.fn(),
        once: jest.fn(),
        emit: jest.fn(async () => {}),
        makeFirst: jest.fn(),
    },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    extension_prompts: {},
    getRequestHeaders: jest.fn(() => ({ 'X-CSRF-Token': 'test' })),
    isRunningInLukerAndroidApp: () => false,
    isRunningInLukerHarmonyApp: () => false,
    main_api: 'openai',
    max_context: 4096,
    online_status: 'no_connection',
    saveSettings: jest.fn(async () => ({ ok: true })),
    saveSettingsDebounced: jest.fn(),
}));

const trackedIntervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    trackedIntervals.push(handle);
    return handle;
};

await import('../../public/scripts/RossAscends-mods.js');
const secretsMod = await import('../../public/scripts/secrets.js');
const runPanelMod = await import('../../public/scripts/run-panel/index.js');
const { getContext } = await import('../../public/scripts/st-context.js');
await import('../../public/scripts/lukerContext.js');

globalThis.setInterval = realSetInterval;
for (const handle of trackedIntervals) {
    handle?.unref?.();
    clearInterval(handle);
}

describe('readSecretState return-status contract', () => {
    let consoleErrorSpy;
    let consoleWarnSpy;
    const origFetch = globalThis.fetch;

    beforeEach(() => {
        consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        secretsMod.primeSecretStateSnapshot(null);
    });

    afterEach(() => {
        consoleErrorSpy.mockRestore();
        consoleWarnSpy.mockRestore();
        globalThis.fetch = origFetch;
    });

    test('returns true and applies state when /api/secrets/read succeeds', async () => {
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                api_key_openai: [{ id: 'sec-1', label: 'Key 1', active: true }],
            }),
        }));

        const ok = await secretsMod.readSecretState();

        expect(ok).toBe(true);
        expect(secretsMod.secret_state.api_key_openai).toEqual([
            { id: 'sec-1', label: 'Key 1', active: true },
        ]);
    });

    test('returns false and preserves previous secret_state on non-2xx HTTP status', async () => {
        secretsMod.primeSecretStateSnapshot({
            api_key_openai: [{ id: 'sec-prev', label: 'Prev', active: true }],
        });
        expect(await secretsMod.readSecretState()).toBe(true);

        globalThis.fetch = jest.fn(async () => ({
            ok: false,
            status: 500,
            json: async () => ({ error: 'Unexpected token in secrets.json' }),
        }));

        const ok = await secretsMod.readSecretState();

        expect(ok).toBe(false);
        expect(secretsMod.secret_state.api_key_openai).toEqual([
            { id: 'sec-prev', label: 'Prev', active: true },
        ]);
        expect(consoleErrorSpy).toHaveBeenCalledWith(
            expect.stringContaining('HTTP 500: Unexpected token in secrets.json'),
        );
    });

    test('returns false when fetch throws a network error', async () => {
        globalThis.fetch = jest.fn(async () => {
            throw new Error('network down');
        });

        const ok = await secretsMod.readSecretState();

        expect(ok).toBe(false);
        expect(consoleErrorSpy).toHaveBeenCalled();
    });

    test('returns false and preserves secret_state when 200 response payload is null or array', async () => {
        secretsMod.primeSecretStateSnapshot({
            api_key_openai: [{ id: 'sec-keep', label: 'Keep', active: true }],
        });
        expect(await secretsMod.readSecretState()).toBe(true);

        for (const invalidPayload of [null, ['unexpected-array'], 'string-payload']) {
            globalThis.fetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => invalidPayload,
            }));

            expect(await secretsMod.readSecretState()).toBe(false);
            expect(secretsMod.secret_state.api_key_openai).toEqual([
                { id: 'sec-keep', label: 'Keep', active: true },
            ]);
        }
    });

    test('getSecretLabelById masks raw single-line keys and hides JSON credential payloads', async () => {
        secretsMod.primeSecretStateSnapshot({
            api_key_openai: [
                { id: 'sec-masked', label: 'Masked Key', value: '*******xyz', active: true },
                { id: 'sec-raw', label: 'Exposed Key', value: 'sk-live-secret-token-987', active: false },
            ],
            vertexai_service_account_json: [
                {
                    id: 'sec-sa',
                    label: 'Vertex SA',
                    value: '{\n  "type": "service_account",\n  "private_key": "-----BEGIN PRIVATE KEY-----"\n}',
                    active: true,
                },
            ],
        });
        await secretsMod.readSecretState();

        expect(secretsMod.getSecretLabelById('sec-masked')).toBe('Masked Key (*******xyz)');
        expect(secretsMod.getSecretLabelById('sec-raw')).toBe('Exposed Key (*******987)');
        expect(secretsMod.getSecretLabelById('sec-sa')).toBe('Vertex SA');
    });
});

describe('run-panel three-layer export parity', () => {
    test('exposes identical public runPanel surface across Layer 1, lukerContext, and getContext() without leaking syncRunPanelMenuItem', () => {
        const ctx = getContext();
        const l2 = globalThis.lukerContext;

        expect(Object.hasOwn(runPanelMod, 'syncRunPanelMenuItem')).toBe(false);
        expect(Object.hasOwn(ctx.runPanel, 'syncRunPanelMenuItem')).toBe(false);
        expect(Object.hasOwn(l2.runPanel, 'syncRunPanelMenuItem')).toBe(false);

        for (const key of [
            'createRunStore',
            'createRunPanel',
            'PanelRenderer',
            'DEFAULT_KIND_ICONS',
            'events',
            'withRound',
            'withStreamingSection',
            'attachDock',
            'openRunDock',
            'toggleRunDock',
            'getRunRecorder',
            'getRunDockPrefs',
            'setRunDockPrefs',
            'resetRunDockPosition',
            'subscribeRunDockPrefs',
        ]) {
            expect(runPanelMod[key]).toBeDefined();
            expect(ctx.runPanel[key]).toBe(runPanelMod[key]);
            expect(l2.runPanel[key]).toBe(runPanelMod[key]);
        }
    });
});
