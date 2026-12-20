/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { describe, test, expect, jest } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';
import { getSearchProviderDefinition } from '../../public/scripts/extensions/search-tools/providers.js';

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
        if (typeof target === 'function') return undefined;
        const api = {
            length: 0,
            on: () => api,
            off: () => api,
            val: () => api,
            attr: () => '',
            prop: () => api,
            addClass: () => api,
            removeClass: () => api,
            toggleClass: () => api,
            show: () => api,
            hide: () => api,
            empty: () => api,
            append: () => api,
            text: () => api,
            each: () => api,
            find: () => api,
        };
        return api;
    }
    jQuery.escapeSelector = (s) => String(s ?? '');
    globalThis.$ = jQuery;
    globalThis.jQuery = jQuery;
}
installJQuery();

jest.unstable_mockModule('../../public/script.js', () => ({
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
    isRunningInLukerAndroidApp: () => false,
    isRunningInLukerHarmonyApp: () => false,
    main_api: 'openai',
    max_context: 4096,
    online_status: 'no_connection',
    saveSettings: async () => ({ ok: true }),
    saveSettingsDebounced: () => {},
}));

const trackedIntervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    trackedIntervals.push(handle);
    return handle;
};

await import('../../public/scripts/RossAscends-mods.js');
const { SlashCommandParser } = await import('../../public/scripts/slash-commands/SlashCommandParser.js');
const clientSecrets = await import('../../public/scripts/secrets.js');

globalThis.setInterval = realSetInterval;
for (const handle of trackedIntervals) {
    handle?.unref?.();
    clearInterval(handle);
}

describe('EXA secret key registration', () => {
    test('server SECRET_KEYS exposes EXA', async () => {
        const { SECRET_KEYS } = await import('../../src/endpoints/secrets.js');
        expect(SECRET_KEYS.EXA).toBe('api_key_exa');
    });

    test('client secrets.js registers EXA key and Exa friendly label consistently with search-tools provider', () => {
        expect(clientSecrets.SECRET_KEYS.EXA).toBe('api_key_exa');
        expect(getSearchProviderDefinition('exa').secretKey).toBe('api_key_exa');

        for (const key of Object.keys(SlashCommandParser.commands)) {
            delete SlashCommandParser.commands[key];
        }
        clientSecrets.initSecrets();

        const secretIdCmd = SlashCommandParser.commands['secret-id'];
        expect(secretIdCmd).toBeDefined();
        const keyArg = secretIdCmd.namedArgumentList.find((arg) => arg.name === 'key');
        expect(keyArg).toBeDefined();
        const enumValues = keyArg.enumProvider();
        const exaEnum = enumValues.find((entry) => entry.value === 'api_key_exa');
        expect(exaEnum).toBeDefined();
        expect(exaEnum.description).toBe('Exa');
    });
});
