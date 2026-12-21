/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });
globalThis.CSS ??= { supports: () => false, escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
const require = createRequire(import.meta.url);
jest.unstable_mockModule('fflate', () => require('fflate'));

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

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

const mockCharacters = [
    { avatar: 'Alice.png', name: 'Alice', data: { extensions: {} } },
    { avatar: 'Bob.png', name: 'Bob', data: { extensions: {} } },
];

let activePresetState = {
    apiId: 'openai',
    name: 'GlobalPreset',
    origin: { kind: 'global' },
};

jest.unstable_mockModule('../../public/scripts/preset-manager.js', () => ({
    autoSelectPreset: async () => {},
    initPresetManager: async () => {},
    getPresetManager: (apiId = '') => {
        const effectiveApi = apiId || activePresetState.apiId;
        if (effectiveApi !== activePresetState.apiId) return null;
        return {
            apiId: activePresetState.apiId,
            getSelectedPresetName: () => activePresetState.name,
            getSelectedPresetOrigin: () => activePresetState.origin,
        };
    },
}));

jest.unstable_mockModule('../../public/script.js', () => ({
    ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
    CONNECT_API_MAP: {},
    EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
    animation_duration: 0,
    characters: mockCharacters,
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
    name1: 'Hero[1]',
    name2: 'Alice',
    online_status: 'no_connection',
    saveSettings: async () => ({ ok: true }),
    saveSettingsDebounced: () => {},
    substituteParams: (s) => String(s ?? '').replaceAll('{{user}}', 'Hero[1]').replaceAll('{{char}}', 'Alice'),
    substituteParamsExtended: (s, _opts, postProcessFn) => {
        const fmt = (val) => (typeof postProcessFn === 'function' ? postProcessFn(val) : val);
        return String(s ?? '')
            .replaceAll('{{user}}', fmt('Hero[1]'))
            .replaceAll('{{char}}', fmt('Alice'));
    },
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
const { pauseRegexScript, unpauseRegexScript } = await import('../../public/scripts/extensions/regex/redos-reporter.js');
const { buildSandboxWorkerSource } = await import('../../public/scripts/extensions/regex/redos-ai-sandbox.js');
const { getContext } = await import('../../public/scripts/st-context.js');
await import('../../public/scripts/lukerContext.js');
globalThis.Luker = { getContext };
const { buildContext } = await import('../../public/scripts/extensions/card-app/context.js');

globalThis.setInterval = realSetInterval;
for (const handle of trackedIntervals) {
    handle?.unref?.();
    clearInterval(handle);
}

/**
 * Runs the real `buildSandboxWorkerSource()` script inside a lightweight VM
 * Worker stub so tests exercise the real Worker compilation/matching code
 * without depending on browser Blob Workers under jsdom.
 */
function createVmSandboxWorker({ delayMs = 0, onTerminate = null } = {}) {
    let terminated = false;
    let pendingTimer = null;
    const worker = {
        onmessage: null,
        onerror: null,
        postMessage(data) {
            const run = () => {
                if (terminated) return;
                try {
                    selfObj.onmessage?.({ data });
                } catch (err) {
                    worker.onerror?.({ message: err?.message || String(err) });
                }
            };
            if (delayMs > 0) {
                pendingTimer = setTimeout(run, delayMs);
            } else {
                queueMicrotask(run);
            }
        },
        terminate() {
            terminated = true;
            if (pendingTimer) {
                clearTimeout(pendingTimer);
                pendingTimer = null;
            }
            onTerminate?.();
        },
    };
    const selfObj = {
        onmessage: null,
        postMessage(payload) {
            if (terminated) return;
            queueMicrotask(() => {
                if (!terminated) {
                    worker.onmessage?.({ data: payload });
                }
            });
        },
    };
    const sandbox = {
        self: selfObj,
        performance: globalThis.performance,
        RegExp,
        Error,
        String,
        Number,
        Array,
        Object,
    };
    vm.runInNewContext(buildSandboxWorkerSource(), sandbox);
    return worker;
}

describe('Three-layer ctx.regex allow/pause helpers and Worker testScript', () => {
    beforeEach(() => {
        const ctx = getContext();
        ctx.extensionSettings.character_allowed_regex = [];
        ctx.extensionSettings.preset_allowed_regex = {};
        activePresetState = {
            apiId: 'openai',
            name: 'GlobalPreset',
            origin: { kind: 'global' },
        };
        unpauseRegexScript('slow-script-1');
    });

    test('exposes isScopedAllowed, setScopedAllowed, isPresetAllowed, setPresetAllowed, isScriptPaused, testScript across all 3 layers', () => {
        const ctx = getContext();
        const l2 = globalThis.lukerContext;
        const l3 = buildContext(document.createElement('div'), 'Alice', {});

        const methods = [
            'isScopedAllowed',
            'setScopedAllowed',
            'isPresetAllowed',
            'setPresetAllowed',
            'isScriptPaused',
            'testScript',
        ];
        for (const name of methods) {
            expect(typeof regexEngine[name]).toBe('function');
            expect(typeof ctx.regex[name]).toBe('function');
            expect(l2.regex[name]).toBe(ctx.regex[name]);
            expect(typeof l3.regex[name]).toBe('function');
        }

        // Scoped allowlist toggle
        expect(ctx.regex.isScopedAllowed(mockCharacters[0])).toBe(false);
        ctx.regex.setScopedAllowed(mockCharacters[0], true);
        expect(ctx.regex.isScopedAllowed(mockCharacters[0])).toBe(true);
        expect(ctx.regex.isScopedAllowed('Alice.png')).toBe(true);
        expect(l3.regex.isScopedAllowed(mockCharacters[0])).toBe(true);
        ctx.regex.setScopedAllowed('Alice.png', false);
        expect(ctx.regex.isScopedAllowed(mockCharacters[0])).toBe(false);

        // Preset allowlist toggle
        expect(ctx.regex.isPresetAllowed('openai', 'Default')).toBe(false);
        ctx.regex.setPresetAllowed('openai', 'Default', true);
        expect(ctx.regex.isPresetAllowed('openai', 'Default')).toBe(true);
        expect(l3.regex.isPresetAllowed('openai', 'Default')).toBe(true);
        ctx.regex.setPresetAllowed('openai', 'Default', false);
        expect(ctx.regex.isPresetAllowed('openai', 'Default')).toBe(false);

        // Pause status check
        expect(ctx.regex.isScriptPaused('slow-script-1')).toBe(false);
        pauseRegexScript('slow-script-1');
        expect(ctx.regex.isScriptPaused('slow-script-1')).toBe(true);
        expect(l3.regex.isScriptPaused('slow-script-1')).toBe(true);

        l3._dispose();
    });

    test('supports active-target boolean shorthand and character-bound preset origin across ctx.regex and CardApp ctx.regex', () => {
        const ctx = getContext();
        const l3 = buildContext(document.createElement('div'), 'Alice', {});

        try {
            // 1. Scoped shorthand: setScopedAllowed(true/false) + 0-arg isScopedAllowed()
            expect(ctx.regex.isScopedAllowed()).toBe(false);
            ctx.regex.setScopedAllowed(true);
            expect(ctx.regex.isScopedAllowed()).toBe(true);
            expect(ctx.regex.isScopedAllowed('Alice.png')).toBe(true);
            expect(l3.regex.isScopedAllowed()).toBe(true);
            l3.regex.setScopedAllowed(false);
            expect(ctx.regex.isScopedAllowed()).toBe(false);
            expect(l3.regex.isScopedAllowed()).toBe(false);

            // 2. Active global preset shorthand: setPresetAllowed(true/false) + 0-arg isPresetAllowed()
            activePresetState = {
                apiId: 'openai',
                name: 'SharedName',
                origin: { kind: 'global' },
            };
            expect(ctx.regex.isPresetAllowed()).toBe(false);
            ctx.regex.setPresetAllowed(true);
            expect(ctx.regex.isPresetAllowed()).toBe(true);
            expect(l3.regex.isPresetAllowed()).toBe(true);
            expect(ctx.regex.isPresetAllowed('openai', 'SharedName')).toBe(true);
            l3.regex.setPresetAllowed(false);
            expect(ctx.regex.isPresetAllowed()).toBe(false);

            // 3. Active character-bound preset: uses character-bound origin allowlist, isolated from global
            activePresetState = {
                apiId: 'openai',
                name: 'SharedName',
                origin: { kind: 'character', avatar: 'Alice.png' },
            };
            // Allowing the global preset of the same name must NOT satisfy the active character-bound preset
            ctx.regex.setPresetAllowed('openai', 'SharedName', true);
            expect(ctx.regex.isPresetAllowed('openai', 'SharedName')).toBe(true);
            expect(ctx.regex.isPresetAllowed()).toBe(false);
            expect(l3.regex.isPresetAllowed()).toBe(false);

            // Boolean shorthand toggles the active character-bound preset allowlist
            ctx.regex.setPresetAllowed(true);
            expect(ctx.regex.isPresetAllowed()).toBe(true);
            expect(ctx.regex.isPresetAllowed(null, null)).toBe(true);
            expect(ctx.regex.isPresetAllowed(undefined, undefined)).toBe(true);
            expect(l3.regex.isPresetAllowed()).toBe(true);
            expect(ctx.regex.isPresetAllowed({
                apiId: 'openai',
                name: 'SharedName',
                origin: { kind: 'character', avatar: 'Alice.png' },
            })).toBe(true);

            // Disallowing via CardApp ctx.regex shorthand leaves global preset allowlist untouched
            l3.regex.setPresetAllowed(false);
            expect(ctx.regex.isPresetAllowed()).toBe(false);
            expect(ctx.regex.isPresetAllowed(null, null)).toBe(false);
            expect(ctx.regex.isPresetAllowed('openai', 'SharedName')).toBe(true);

            // Positional null/null matches setPresetAllowed(null, null, true) active-origin resolution
            ctx.regex.setPresetAllowed(null, null, true);
            expect(ctx.regex.isPresetAllowed(null, null)).toBe(true);
            expect(ctx.regex.isPresetAllowed()).toBe(true);
            ctx.regex.setPresetAllowed(null, null, false);
            expect(ctx.regex.isPresetAllowed(null, null)).toBe(false);

            // Explicit ref and 4-arg forms continue to work
            ctx.regex.setPresetAllowed({
                apiId: 'openai',
                name: 'SharedName',
                origin: { kind: 'character', avatar: 'Alice.png' },
            }, true);
            expect(ctx.regex.isPresetAllowed()).toBe(true);
            ctx.regex.setPresetAllowed('openai', 'SharedName', false, { kind: 'character', avatar: 'Alice.png' });
            expect(ctx.regex.isPresetAllowed()).toBe(false);

            // Empty ref object `{}` shares the active character-bound origin between isPresetAllowed and setPresetAllowed
            ctx.regex.setPresetAllowed({}, true);
            expect(ctx.regex.isPresetAllowed({})).toBe(true);
            expect(ctx.regex.isPresetAllowed()).toBe(true);
            ctx.regex.setPresetAllowed({}, false);
            expect(ctx.regex.isPresetAllowed({})).toBe(false);

            // 3-arg object ref with explicit origin in third slot
            ctx.regex.setPresetAllowed({ apiId: 'openai', name: 'SharedName' }, true, { kind: 'character', avatar: 'Alice.png' });
            expect(ctx.regex.isPresetAllowed()).toBe(true);
            ctx.regex.setPresetAllowed(false, { kind: 'character', avatar: 'Alice.png' });
            expect(ctx.regex.isPresetAllowed()).toBe(false);
        } finally {
            l3._dispose();
        }
    });

    test('CardApp ctx.regex pins scoped allowlist to its bound character and rejects writes after dispose', () => {
        const ctx = getContext();
        const aliceCtx = buildContext(document.createElement('div'), 'Alice', {});

        ctx.regex.setScopedAllowed('Bob.png', true);
        expect(ctx.regex.isScopedAllowed('Bob.png')).toBe(true);
        expect(ctx.regex.isScopedAllowed('Alice.png')).toBe(false);

        // Passing another character avatar to CardApp ctx.regex must still read/write Alice only
        expect(aliceCtx.regex.isScopedAllowed('Bob.png')).toBe(false);
        aliceCtx.regex.setScopedAllowed(true);
        expect(ctx.regex.isScopedAllowed('Alice.png')).toBe(true);
        expect(aliceCtx.regex.isScopedAllowed()).toBe(true);

        // Attempting to disallow Bob by passing a second argument cannot touch Bob
        aliceCtx.regex.setScopedAllowed('Bob.png', false);
        expect(ctx.regex.isScopedAllowed('Bob.png')).toBe(true);
        expect(ctx.regex.isScopedAllowed('Alice.png')).toBe(true);

        aliceCtx._dispose();

        expect(() => aliceCtx.regex.setScopedAllowed(false)).toThrow(/disposed/i);
        expect(() => aliceCtx.regex.setPresetAllowed(true)).toThrow(/disposed/i);
    });

    test('exposes ctx.regex.refreshPanel and invokes registered panel refresher', async () => {
        const ctx = getContext();
        const l2 = globalThis.lukerContext;
        expect(typeof ctx.regex.refreshPanel).toBe('function');
        expect(l2.regex.refreshPanel).toBe(ctx.regex.refreshPanel);

        const refresher = jest.fn(async () => 'refreshed');
        regexEngine.registerPanelRefresher(refresher);
        try {
            await expect(ctx.regex.refreshPanel()).resolves.toBe('refreshed');
            expect(refresher).toHaveBeenCalledTimes(1);
        } finally {
            regexEngine.registerPanelRefresher(null);
        }
    });

    test('testScript expands replaceString macros per match after Worker capture substitution matching runRegexScript', async () => {
        const ctx = getContext();
        let rollCount = 0;
        const trimCalls = [];
        const substitutePlain = (text, opts) => {
            if (opts && Object.hasOwn(opts, 'name2Override')) {
                trimCalls.push({ text, opts });
                return String(text).replaceAll('{{char}}', opts.name2Override ?? 'Alice');
            }
            return String(text)
                .replaceAll('{{price}}', '$100 and $<tag>')
                .replaceAll('{{user}}', 'Hero[1]')
                .replace(/\{\{roll\}\}/g, () => String(++rollCount));
        };

        const script = {
            findRegex: '/item:(?<tag>[^,]+)/g',
            replaceString: '[{{price}}|r{{roll}}|$<tag>]',
            trimStrings: ['{{char}}_'],
            substituteRegex: ctx.regex.substituteFindRegex.NONE,
        };
        const sampleText = 'item:Bob_{{user}}, item:Bob_sword';

        const result = await ctx.regex.testScript({
            script,
            sampleText,
            characterOverride: 'Bob',
            createWorker: () => createVmSandboxWorker(),
            macroDeps: { substitutePlain },
        });

        expect(result.ok).toBe(true);
        expect(result.matched).toBe(true);
        expect(result.matchCount).toBe(2);
        expect(result.output).toBe('[$100 and $<tag>|r1|Hero[1]], [$100 and $<tag>|r2|sword]');
        expect(trimCalls).toEqual([{ text: '{{char}}_', opts: { name2Override: 'Bob' } }]);

        // Verify parity with runtime runRegexScript on the same input
        rollCount = 0;
        const runtimeOutput = ctx.regex.runRegexScript(script, sampleText, {
            characterOverride: 'Bob',
            substitute: substitutePlain,
        });
        expect(result.output).toBe(runtimeOutput);
    });

    test('testScript reports syntax errors without invoking a Worker', async () => {
        const ctx = getContext();
        const createWorker = jest.fn(() => createVmSandboxWorker());

        const badSyntax = await ctx.regex.testScript({
            script: { findRegex: '/([unclosed/g', replaceString: '' },
            sampleText: 'hello',
            createWorker,
        });
        expect(badSyntax.ok).toBe(false);
        expect(badSyntax.status).toBe('syntax_error');
        expect(badSyntax.matched).toBe(false);
        expect(badSyntax.error).toBeTruthy();
        expect(createWorker).not.toHaveBeenCalled();

        const badFlags = await ctx.regex.testScript({
            script: { findRegex: '/abc/gg', replaceString: 'x' },
            sampleText: 'abc',
            createWorker,
        });
        expect(badFlags.ok).toBe(false);
        expect(badFlags.status).toBe('syntax_error');
        expect(badFlags.error).toMatch(/flags/i);
        expect(createWorker).not.toHaveBeenCalled();
    });

    test('testScript expands findRegex, trimStrings, and replaceString macros and executes match/replacement in Worker', async () => {
        const ctx = getContext();
        const result = await ctx.regex.testScript({
            script: {
                findRegex: '/({{user}}):\\s*(\\w+)/g',
                replaceString: '{{char}} heard {{match}} -> [$2]',
                trimStrings: ['{{char}}_'],
                substituteRegex: ctx.regex.substituteFindRegex.ESCAPED,
            },
            sampleText: 'Hero[1]: Alice_quest',
            createWorker: () => createVmSandboxWorker(),
        });

        expect(result.ok).toBe(true);
        expect(result.status).toBe('ok');
        expect(result.matched).toBe(true);
        expect(result.preparedFindRegex).toBe('/(Hero\\[1\\]):\\s*(\\w+)/g');
        expect(result.output).toBe('Alice heard Hero[1]: quest -> [quest]');
        expect(typeof result.elapsedMs).toBe('number');
        expect(result.error).toBeNull();
    });

    test('testScript reports matched=false when pattern does not match sampleText', async () => {
        const ctx = getContext();
        const result = await ctx.regex.testScript({
            script: {
                findRegex: '/<thought>[\\s\\S]*?<\\/thought>/g',
                replaceString: '',
                substituteRegex: ctx.regex.substituteFindRegex.NONE,
            },
            sampleText: 'Plain dialogue with no tags.',
            createWorker: () => createVmSandboxWorker(),
        });

        expect(result.ok).toBe(true);
        expect(result.status).toBe('ok');
        expect(result.matched).toBe(false);
        expect(result.output).toBe('Plain dialogue with no tags.');
    });

    test('testScript cancels promptly via AbortSignal and terminates the Worker with zero clock timeout', async () => {
        const ctx = getContext();
        const controller = new AbortController();
        let terminated = false;

        const runPromise = ctx.regex.testScript({
            script: {
                findRegex: '/foo/g',
                replaceString: 'bar',
            },
            sampleText: 'foo',
            signal: controller.signal,
            createWorker: () => createVmSandboxWorker({
                delayMs: 500,
                onTerminate: () => { terminated = true; },
            }),
        });

        controller.abort();
        const res = await runPromise;

        expect(terminated).toBe(true);
        expect(res.ok).toBe(false);
        expect(res.status).toBe('aborted');
        expect(res.aborted).toBe(true);

        // Verify no wall-clock timeout mechanism exists in sandbox-core / redos-ai-sandbox
        const sandboxSource = fs.readFileSync(
            path.join(REPO_ROOT, 'public/scripts/extensions/regex/redos-ai-sandbox.js'),
            'utf8',
        );
        expect(sandboxSource).not.toMatch(/AbortSignal\.timeout|setTimeout\s*\(/);
    });
});
