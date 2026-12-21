// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { installBrowserModuleContext, installDomReadyJQuery } from '../util/browser-module-context.js';

const jqueryEnv = installDomReadyJQuery();
globalThis.window = globalThis.window || globalThis;
globalThis.document = globalThis.document || {
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
};

const extensionSettingsMock = { memory_graph: {} };
const browserEnv = installBrowserModuleContext({
    extensionSettings: extensionSettingsMock,
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('UNSET_VALUE'),
    },
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'alice.png', file_name: 'chat-1' }),
    saveSettings: () => Promise.resolve({ ok: true, status: 'saved' }),
    saveSettingsDebounced: () => {},
    download: () => {},
    getFileText: () => Promise.resolve(''),
    getStringHash: () => '',
    escapeHtml: (s) => String(s || ''),
    worldInfoEntry: {
        template: {
            uid: 0,
            key: [],
            keysecondary: [],
            comment: '',
            content: '',
            constant: false,
            disable: false,
            order: 100,
            position: 0,
            depth: 4,
            role: 0,
        },
        setGlobalSelection: () => {},
    },
    addLocaleData: () => {},
    translate: (k) => String(k ?? ''),
    getCurrentLocale: () => 'en-US',
    registerExtensionApi: () => {},
    getExtensionApi: () => null,
    eventSource: { on: () => {}, off: () => {}, emit: () => {} },
    eventTypes: {},
    lib: {
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
    },
});

afterAll(() => {
    browserEnv.restore();
    jqueryEnv.restore();
});

jest.unstable_mockModule('../../public/lib.js', async () => {
    const { default: lodash } = await import('lodash');
    return {
        lodash,
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
    };
});
jest.unstable_mockModule('../../public/scripts/request-compression.js', () => ({
    compressRequest: async (r) => r,
}));
jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    Popup: class { constructor() {} show() { return Promise.resolve(); } },
    POPUP_TYPE: { DISPLAY: 0, INPUT: 1, CONFIRM: 2 },
    POPUP_RESULT: { CANCELLED: 0, AFFIRMATIVE: 1 },
}));
jest.unstable_mockModule('../../public/scripts/st-context.js', () => ({
    getContext: () => ({}),
}));
jest.unstable_mockModule('../../public/script.js', () => ({
    event_types: {},
    eventSource: { on: () => {}, off: () => {}, emit: () => {} },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    resolveChatStateTarget: () => ({
        is_group: false, avatar_url: 'alice.png', file_name: 'chat-1',
    }),
    saveSettings: () => Promise.resolve(),
    saveSettingsDebounced: () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: extensionSettingsMock,
    getContext: () => ({}),
    registerExtensionApi: () => {},
    UNSET_VALUE: Symbol('UNSET_VALUE'),
}));
jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    performFuzzySearch: () => [],
}));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    download: () => {},
    getFileText: () => Promise.resolve(''),
    getStringHash: () => '',
    escapeHtml: (s) => String(s || ''),
}));
jest.unstable_mockModule('../../public/scripts/world-info.js', () => ({
    newWorldInfoEntryTemplate: {
        uid: 0,
        key: [],
        keysecondary: [],
        comment: '',
        content: '',
        constant: false,
        disable: false,
        order: 100,
        position: 0,
        depth: 4,
        role: 0,
    },
    setGlobalWorldInfoSelection: () => {},
    world_info_position: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    addLocaleData: () => {},
    translate: (k) => k,
    getCurrentLocale: () => 'en-US',
    t: (k) => k,
}));
jest.unstable_mockModule(
    '../../public/scripts/extensions/connection-manager/profile-resolver.js',
    () => ({ getChatCompletionConnectionProfiles: () => [] }),
);
jest.unstable_mockModule(
    '../../public/scripts/extensions/connection-manager/embed-rerank.js',
    () => ({
        renderProfileSelect: () => '',
        upsertEmbeddingProfile: () => {},
        upsertRerankProfile: () => {},
        getEmbeddingProfileById: () => null,
        getRerankProfileById: () => null,
    }),
);
jest.unstable_mockModule(
    '../../public/scripts/lib/function-call-runtime.js',
    () => ({ TOOL_PROTOCOL_STYLE: {}, validateParsedToolCalls: () => true }),
);
jest.unstable_mockModule('../../public/scripts/embedding-service.js', () => ({
    EmbeddingService: class {},
}));

let reloadActiveStore;

beforeAll(async () => {
    const mod = await import('../../public/scripts/extensions/memory-graph/main.js');
    reloadActiveStore = mod.reloadActiveStore;
});

beforeEach(() => {
    extensionSettingsMock.memory_graph = {
        enabled: true,
        nodeTypeSchema: [
            {
                id: 'event_table',
                label: 'Events',
                tableName: 'event_table',
                tableColumns: ['role', 'status'],
                alwaysInject: true,
            },
        ],
    };
});

function createReloadContext(graphPayload) {
    const worldBooks = new Map([
        ['__MEMORY_GRAPH__', { entries: {} }],
    ]);
    const saveWorldInfo = jest.fn(async (bookName, data) => {
        worldBooks.set(bookName, structuredClone(data));
    });
    const invalidateFloorStateCache = jest.fn();

    const ctx = {
        characterId: 0,
        characters: [{ avatar: 'alice.png', name: 'Alice', data: { extensions: {} } }],
        chat: [
            { is_user: true, mes: 'hello' },
            { is_user: false, mes: 'world' },
        ],
        chatId: 'chat-1',
        invalidateFloorStateCache,
        getChatState: jest.fn(async (ns) => {
            if (ns === 'memory_graph__meta') {
                return { ok: true, state: { schemaVersion: 2, latestSeq: 1 } };
            }
            return { ok: true, state: null };
        }),
        createFloorState: jest.fn(async () => ({
            ready: async () => {},
            get: async () => ({ ok: true, state: structuredClone(graphPayload) }),
            destroy: () => {},
        })),
        loadWorldInfo: jest.fn(async (bookName) => (
            worldBooks.has(bookName) ? structuredClone(worldBooks.get(bookName)) : null
        )),
        saveWorldInfo,
        worldNames: ['__MEMORY_GRAPH__'],
        updateWorldInfoList: jest.fn(async () => {}),
    };

    return { ctx, worldBooks, saveWorldInfo, invalidateFloorStateCache };
}

describe('memory-graph reloadActiveStore persistent lorebook projection sync', () => {
    test('syncs managed CORE_PACKET World Info entry after reloading VFS-mutated Always-Inject nodes', async () => {
        const graphPayload = {
            version: 4,
            nodes: {
                ev_watch: {
                    id: 'ev_watch',
                    type: 'event_table',
                    level: 'semantic',
                    title: 'Alice Lantern Watch',
                    summary: 'Captain of the lantern watch.',
                    fields: { role: 'Captain', status: 'Alert' },
                    seqFrom: 1,
                    seqTo: 1,
                },
            },
            edges: [],
            coveredAssistantSeq: 1,
            appliedSeqTo: 1,
            loggedSeqTo: 1,
        };
        const { ctx, worldBooks, saveWorldInfo, invalidateFloorStateCache } = createReloadContext(graphPayload);

        const res = await reloadActiveStore(ctx);

        expect(res.ok).toBe(true);
        expect(res.nodeCount).toBe(1);
        expect(invalidateFloorStateCache).toHaveBeenCalledWith('memory_graph');
        expect(saveWorldInfo).toHaveBeenCalledTimes(1);

        const savedBook = worldBooks.get('__MEMORY_GRAPH__');
        const coreEntries = Object.values(savedBook.entries).filter(
            (e) => String(e.comment || '').includes('CORE_PACKET'),
        );
        expect(coreEntries).toHaveLength(1);
        expect(coreEntries[0].content).toContain('Core event_table');
        expect(coreEntries[0].content).toContain('Captain');
        expect(coreEntries[0].content).toContain('Alert');
    });

    test('skips persistent lorebook projection sync when memory graph is disabled', async () => {
        extensionSettingsMock.memory_graph = { enabled: false };
        const graphPayload = {
            version: 4,
            nodes: {
                ev_watch: {
                    id: 'ev_watch',
                    type: 'event_table',
                    level: 'semantic',
                    title: 'Alice Lantern Watch',
                    summary: 'Captain',
                    seqFrom: 1,
                    seqTo: 1,
                },
            },
            edges: [],
        };
        const { ctx, saveWorldInfo } = createReloadContext(graphPayload);

        const res = await reloadActiveStore(ctx);
        expect(res.ok).toBe(true);
        expect(saveWorldInfo).not.toHaveBeenCalled();
    });
});
