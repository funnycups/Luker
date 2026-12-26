/**
 * Shared browser context setup for tests that import
 * `public/scripts/extensions/memory-graph/main.js` under Jest.
 *
 * `memory-graph/main.js` reads runtime host services through `getContext()` /
 * `globalThis.lukerContext`, so installing a lightweight browser context
 * suffices without `jest.unstable_mockModule` stacks.
 */

import { installBrowserModuleContext, installDomReadyJQuery } from '../../util/browser-module-context.js';
import { createTestResolveTaskAi } from '../../_mock-task-ai.js';

installDomReadyJQuery();
globalThis.window = globalThis.window || globalThis;
globalThis.document = globalThis.document || {
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
};

const extensionSettingsMock = { memory_graph: {} };

const mockLukerContext = {
    extensionSettings: extensionSettingsMock,
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('UNSET_VALUE'),
    },
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'avatar.png', file_name: 'chat' }),
    saveSettings: () => Promise.resolve({ ok: true, status: 'saved' }),
    saveSettingsDebounced: () => {},
    download: () => {},
    getFileText: () => Promise.resolve(''),
    getStringHash: () => '',
    escapeHtml: (s) => String(s || ''),
    worldInfoEntry: {
        template: () => ({}),
        setGlobalSelection: async () => false,
    },
    addLocaleData: () => {},
    translate: (k) => String(k ?? ''),
    getCurrentLocale: () => 'en-US',
    registerExtensionApi: () => {},
    getExtensionApi: () => null,
    resolveTaskAi: createTestResolveTaskAi(() => mockLukerContext),
    eventSource: { on: () => {}, off: () => {}, emit: () => {} },
    eventTypes: {},
    lib: {
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
    },
};
installBrowserModuleContext(mockLukerContext);
globalThis.lukerContext = mockLukerContext;

export { extensionSettingsMock, mockLukerContext };
