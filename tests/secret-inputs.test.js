/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from './bookmarks/_mocks/script-exports.js';
import { settingsToUpdate } from '../public/scripts/lib/openai-preset-fields.js';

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

function makeJQueryWrapper(target) {
    if (typeof target === 'function') {
        return undefined;
    }
    const elements = typeof target === 'string'
        ? (target.trim().startsWith('<') ? [] : Array.from(document.querySelectorAll(target)))
        : (target ? [target] : []);
    const api = {
        0: elements[0],
        length: elements.length,
        on(evt, cb) {
            if (typeof cb !== 'function') return api;
            const names = String(evt).split(/\s+/).map(s => s.split('.')[0]).filter(Boolean);
            for (const el of elements) {
                if (!el?.addEventListener) continue;
                for (const name of names) {
                    el.addEventListener(name, (event) => cb.call(el, event));
                }
            }
            return api;
        },
        off: () => api,
        val(v) {
            if (v === undefined) return elements[0]?.value ?? '';
            for (const el of elements) el.value = v;
            return api;
        },
        prop(name, val) {
            if (arguments.length === 1) return elements[0]?.[name];
            for (const el of elements) if (el) el[name] = val;
            return api;
        },
        attr(name, val) {
            if (arguments.length === 1) return elements[0]?.getAttribute?.(name) ?? '';
            for (const el of elements) el?.setAttribute?.(name, String(val ?? ''));
            return api;
        },
        hasClass(cls) {
            return Boolean(elements[0]?.classList?.contains(cls));
        },
        addClass(...cls) {
            for (const el of elements) el?.classList?.add(...cls);
            return api;
        },
        removeClass(...cls) {
            for (const el of elements) el?.classList?.remove(...cls);
            return api;
        },
        toggleClass(cls) {
            const tokens = String(cls || '').split(/\s+/).filter(Boolean);
            for (const el of elements) {
                for (const token of tokens) {
                    el?.classList?.toggle(token);
                }
            }
            return api;
        },
        toggle: () => api,
        show: () => api,
        hide: () => api,
        empty: () => api,
        append: () => api,
        text: () => api,
        each: () => api,
        find: () => api,
        trigger: () => api,
    };
    return api;
}
makeJQueryWrapper.escapeSelector = (s) => String(s ?? '');
globalThis.$ = makeJQueryWrapper;
globalThis.jQuery = makeJQueryWrapper;

const saveSettingsDebounced = jest.fn();

jest.unstable_mockModule('../public/script.js', () => ({
    ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
    CONNECT_API_MAP: {},
    EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
    animation_duration: 0,
    characters: [],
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
    saveSettingsDebounced,
}));

const trackedIntervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    trackedIntervals.push(handle);
    return handle;
};

await import('../public/scripts/RossAscends-mods.js');
const { SlashCommandParser } = await import('../public/scripts/slash-commands/SlashCommandParser.js');
const { initOpenAI, oai_settings } = await import('../public/scripts/openai.js');
const secretsMod = await import('../public/scripts/secrets.js');

globalThis.setInterval = realSetInterval;
for (const handle of trackedIntervals) {
    handle?.unref?.();
    clearInterval(handle);
}

describe('secret inputs runtime behavior', () => {
    beforeEach(() => {
        saveSettingsDebounced.mockClear();
        for (const key of Object.keys(SlashCommandParser.commands)) {
            delete SlashCommandParser.commands[key];
        }
        document.body.innerHTML = `
            <div id="viewSecrets" key_saved_text="Saved" missing_key_text="Missing"></div>
            <input id="openai_proxy_access_key" type="text" class="text_pole flex1 masked-secret" />
            <div id="openai_proxy_access_key_show" class="menu_button fa-solid fa-eye-slash fa-fw"></div>
            <input id="api_key_azure_openai" type="text" class="text_pole" />
        `;
        oai_settings.proxy_password = '';
    });

    test('binds proxy_password to #openai_proxy_access_key, blocks copy/cut while masked, and toggles reveal cleanly', () => {
        expect(settingsToUpdate.proxy_password.slice(0, 2)).toEqual(['#openai_proxy_access_key', 'proxy_password']);

        initOpenAI();

        const keyInput = document.getElementById('openai_proxy_access_key');
        const toggleBtn = document.getElementById('openai_proxy_access_key_show');

        keyInput.value = 'proxy-secret-token';
        keyInput.dispatchEvent(new Event('input', { bubbles: true }));
        expect(oai_settings.proxy_password).toBe('proxy-secret-token');
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);

        // Copy and cut are blocked while masked-secret class is active
        const maskedCopy = new Event('copy', { bubbles: true, cancelable: true });
        keyInput.dispatchEvent(maskedCopy);
        expect(maskedCopy.defaultPrevented).toBe(true);

        const maskedCut = new Event('cut', { bubbles: true, cancelable: true });
        keyInput.dispatchEvent(maskedCut);
        expect(maskedCut.defaultPrevented).toBe(true);

        // Reveal removes masked-secret, flips icon class, and allows copy/cut
        toggleBtn.click();
        expect(keyInput.classList.contains('masked-secret')).toBe(false);
        expect(toggleBtn.classList.contains('fa-eye')).toBe(true);
        expect(toggleBtn.classList.contains('fa-eye-slash')).toBe(false);

        const unmaskedCopy = new Event('copy', { bubbles: true, cancelable: true });
        keyInput.dispatchEvent(unmaskedCopy);
        expect(unmaskedCopy.defaultPrevented).toBe(false);

        // Re-masking blocks copy/cut again
        toggleBtn.click();
        expect(keyInput.classList.contains('masked-secret')).toBe(true);
        const remaskedCut = new Event('cut', { bubbles: true, cancelable: true });
        keyInput.dispatchEvent(remaskedCut);
        expect(remaskedCut.defaultPrevented).toBe(true);
    });

    test('updates #api_key_azure_openai placeholder through secret state updates on a regular text input', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            secretsMod.initSecrets();
            const azureInput = document.getElementById('api_key_azure_openai');
            expect(azureInput.type).toBe('text');

            secretsMod.primeSecretStateSnapshot({
                [secretsMod.SECRET_KEYS.AZURE_OPENAI]: [{ id: 'az-1', label: 'Corp Azure', value: '*******123', active: true }],
            });
            expect(await secretsMod.readSecretState()).toBe(true);
            expect(secretsMod.secret_state[secretsMod.SECRET_KEYS.AZURE_OPENAI]).toHaveLength(1);
            expect(azureInput.getAttribute('placeholder')).toContain('Corp Azure');
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('masks raw single-line keys, hides JSON payloads across placeholders/datalists/enum providers, and resolves host-scoped IDs', async () => {
        document.body.innerHTML += `
            <input id="api_key_openai" type="text" class="text_pole" />
        `;
        const hostKey = secretsMod.getHostSecretKey('https://api.example.com/v1');
        secretsMod.primeSecretStateSnapshot({
            [secretsMod.SECRET_KEYS.OPENAI]: [
                { id: 'oai-raw', label: '', value: 'sk-live-plaintext-999', active: true },
                { id: 'oai-json', label: 'SA Key', value: '{\n  "private_key": "SECRET"\n}', active: false },
            ],
            [hostKey]: [
                { id: 'host-1', label: 'Gateway Key', value: 'sk-host-secret-321', active: true },
            ],
        });
        await secretsMod.readSecretState();

        // Host-scoped secret ID lookup works and masks value
        expect(secretsMod.getSecretLabelById('host-1')).toBe('Gateway Key (*******321)');

        // Active secret placeholder never leaks raw key when label is empty
        const openaiInput = document.getElementById('api_key_openai');
        expect(openaiInput.getAttribute('placeholder')).toContain('*******999');
        expect(openaiInput.getAttribute('placeholder')).not.toContain('sk-live-plaintext-999');

        // Datalist options never expose raw key or JSON payload
        const datalistOptions = Array.from(document.querySelectorAll(`#${secretsMod.SECRET_KEYS.OPENAI}_datalist option`)).map(o => o.textContent);
        expect(datalistOptions).toEqual(['*******999', 'SA Key']);
        expect(datalistOptions.join(' ')).not.toContain('sk-live-plaintext-999');
        expect(datalistOptions.join(' ')).not.toContain('private_key');
    });

    test('/secret-write allows writing the first secret for an empty key and /secret-delete deletes instead of binding custom credentials', async () => {
        const mockCtx = {
            mainApi: 'openai',
            chatCompletionSettings: oai_settings,
            textCompletionSettings: { type: 'oobabooga' },
        };
        globalThis.SillyTavern = { getContext: () => mockCtx };
        globalThis.Luker = { getContext: () => mockCtx };
        oai_settings.chat_completion_source = 'custom';
        oai_settings.custom_provider_state = {
            active: {
                credential: { mode: 'direct', id: 'cust-1' },
            },
        };

        const fetchCalls = [];
        const origFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const route = String(url);
            const body = init.body ? JSON.parse(init.body) : null;
            fetchCalls.push({ route, body });
            if (route === '/api/secrets/write') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ id: 'written-first-id' }),
                };
            }
            if (route === '/api/secrets/delete') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true }),
                };
            }
            if (route === '/api/secrets/read') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        [secretsMod.SECRET_KEYS.CUSTOM]: [
                            { id: 'cust-1', label: 'Primary Custom', value: '*******111', active: true },
                        ],
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${route}`);
        });

        try {
            await secretsMod.initSecrets();
            secretsMod.primeSecretStateSnapshot({});
            await secretsMod.readSecretState();

            // 1. /secret-write on an empty provider bucket succeeds instead of rejecting empty secret_state[key]
            const writeCmd = SlashCommandParser.commands['secret-write'];
            const createdId = await writeCmd.callback({ key: secretsMod.SECRET_KEYS.OPENAI, label: 'First Key', quiet: 'true' }, 'sk-first-123456');
            expect(createdId).toBe('written-first-id');
            expect(fetchCalls.some(c => c.route === '/api/secrets/write' && c.body?.key === secretsMod.SECRET_KEYS.OPENAI)).toBe(true);

            // 1b. /secret-write accepts host secret keys and rejects unknown or unsafe keys
            const hostKey = secretsMod.getHostSecretKey('api.example.com');
            const hostWrittenId = await writeCmd.callback({ key: hostKey, label: 'Host Key', quiet: 'true' }, 'sk-host-789');
            expect(hostWrittenId).toBe('written-first-id');
            expect(fetchCalls.some(c => c.route === '/api/secrets/write' && c.body?.key === hostKey)).toBe(true);

            const writeCountBeforeInvalid = fetchCalls.filter(c => c.route === '/api/secrets/write').length;
            for (const badKey of ['unknown_secret_key', '_migrated', '__proto__', 'constructor', 'prototype', '../evil', 'api_key_host_']) {
                const badRes = await writeCmd.callback({ key: badKey, quiet: 'true' }, 'sk-bad');
                expect(badRes).toBe('');
            }
            expect(fetchCalls.filter(c => c.route === '/api/secrets/write')).toHaveLength(writeCountBeforeInvalid);

            // 2. Seed custom secret and run /secret-delete: must call /api/secrets/delete (not bindCustomCredential) and reject unknown explicit ID
            secretsMod.primeSecretStateSnapshot({
                [secretsMod.SECRET_KEYS.CUSTOM]: [
                    { id: 'cust-1', label: 'Primary Custom', value: '*******111', active: true },
                ],
            });
            await secretsMod.readSecretState();

            const deleteCmd = SlashCommandParser.commands['secret-delete'];
            const missingDelete = await deleteCmd.callback({ quiet: 'true' }, 'nonexistent-id');
            expect(missingDelete).toBe('');
            expect(fetchCalls.some(c => c.route === '/api/secrets/delete')).toBe(false);

            const deletedId = await deleteCmd.callback({ quiet: 'true' }, 'cust-1');
            expect(deletedId).toBe('cust-1');
            expect(fetchCalls.some(c => c.route === '/api/secrets/delete' && c.body?.id === 'cust-1')).toBe(true);
        } finally {
            globalThis.fetch = origFetch;
        }
    });
});
