/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { expect, jest, test } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';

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
const runPanel = await import('../../public/scripts/run-panel/index.js');
const { getContext } = await import('../../public/scripts/st-context.js');
await import('../../public/scripts/lukerContext.js');

globalThis.setInterval = realSetInterval;
for (const handle of trackedIntervals) {
    handle?.unref?.();
    clearInterval(handle);
}

test('index.js exposes the public surface', () => {
    expect(typeof runPanel.createRunStore).toBe('function');
    expect(typeof runPanel.createRunPanel).toBe('function');
    expect(typeof runPanel.withRound).toBe('function');
    expect(typeof runPanel.withStreamingSection).toBe('function');
    expect(runPanel.events.RUN_STARTED).toBe('run_started');
    expect(typeof runPanel.attachDock).toBe('function');
    expect(typeof runPanel.openRunDock).toBe('function');
    expect(typeof runPanel.toggleRunDock).toBe('function');
    expect(typeof runPanel.getRunRecorder).toBe('function');
    expect(typeof runPanel.getRunDockPrefs).toBe('function');
    expect(typeof runPanel.setRunDockPrefs).toBe('function');
    expect(typeof runPanel.resetRunDockPosition).toBe('function');
    expect(typeof runPanel.subscribeRunDockPrefs).toBe('function');
});

test('getContext().runPanel and lukerContext.runPanel expose the frozen run-panel namespace', () => {
    const ctx = getContext();
    const l2 = globalThis.lukerContext;
    expect(Object.isFrozen(ctx.runPanel)).toBe(true);
    expect(l2.runPanel).toBe(ctx.runPanel);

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
        expect(ctx.runPanel[key]).toBe(runPanel[key]);
    }
});
