/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { describe, test, expect, jest } from '@jest/globals';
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
    name1: 'Traveler',
    name2: 'Lyra',
    online_status: 'no_connection',
    saveSettings: async () => ({ ok: true }),
    saveSettingsDebounced: () => {},
    substituteParams: (s) => String(s ?? ''),
    substituteParamsExtended: (s) => String(s ?? ''),
}));

const trackedIntervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    trackedIntervals.push(handle);
    return handle;
};

await import('../../public/scripts/RossAscends-mods.js');
const regexEngine = await import('../../public/scripts/extensions/regex/engine.js');
const { getContext } = await import('../../public/scripts/st-context.js');
await import('../../public/scripts/lukerContext.js');

globalThis.setInterval = realSetInterval;
for (const handle of trackedIntervals) {
    handle?.unref?.();
    clearInterval(handle);
}

describe('Luker.getContext().regex runtime API contract', () => {
    test('exposes the complete runtime and script regex API surface on getContext().regex and lukerContext.regex', () => {
        const ctx = getContext();
        const l2 = globalThis.lukerContext;

        const requiredFunctions = [
            'applyRegex',
            'runRegexScript',
            'registerRegexProvider',
            'registerManagedRegexProvider',
            'unregisterRegexProvider',
            'getScripts',
            'getScriptsByType',
            'saveScriptsByType',
            'getPluginLanes',
            'omitLegacyPluginScope',
            'normalizePluginScriptRecord',
        ];
        for (const fnName of requiredFunctions) {
            expect(typeof ctx.regex[fnName]).toBe('function');
            expect(l2.regex[fnName]).toBe(ctx.regex[fnName]);
        }

        expect(ctx.regex.placement).toBe(regexEngine.regex_placement);
        expect(l2.regex.placement).toBe(regexEngine.regex_placement);
        expect(ctx.regex.substituteFindRegex).toBe(regexEngine.substitute_find_regex);
        expect(l2.regex.substituteFindRegex).toBe(regexEngine.substitute_find_regex);
        expect(ctx.regex.SCRIPT_TYPES).toBe(regexEngine.SCRIPT_TYPES);
        expect(l2.regex.SCRIPT_TYPES).toBe(regexEngine.SCRIPT_TYPES);
    });

    test('executes runRegexScript and custom regex providers end-to-end through getContext().regex', () => {
        const ctx = getContext();
        const aiOutput = ctx.regex.placement.AI_OUTPUT;

        const directOut = ctx.regex.runRegexScript(
            {
                findRegex: '/\\[tag:(\\w+)\\]/g',
                replaceString: '<$1>',
                trimStrings: [],
                substituteRegex: ctx.regex.substituteFindRegex.NONE,
                disabled: false,
            },
            'Hello [tag:world]!',
        );
        expect(directOut).toBe('Hello <world>!');

        const providerId = 'test-context-regex-provider';
        ctx.regex.registerRegexProvider(providerId, () => [
            {
                id: 'script-1',
                scriptName: 'Redact token',
                findRegex: '/secret-\\d+/g',
                replaceString: '[REDACTED]',
                trimStrings: [],
                placement: [aiOutput],
                disabled: false,
                markdownOnly: false,
                promptOnly: false,
                runOnEdit: true,
                substituteRegex: 0,
                minDepth: null,
                maxDepth: null,
            },
        ]);

        try {
            const transformed = ctx.regex.applyRegex('Token is secret-42.', aiOutput);
            expect(transformed).toBe('Token is [REDACTED].');
        } finally {
            ctx.regex.unregisterRegexProvider(providerId);
        }

        expect(ctx.regex.applyRegex('Token is secret-42.', aiOutput)).toBe('Token is secret-42.');
    });
});
