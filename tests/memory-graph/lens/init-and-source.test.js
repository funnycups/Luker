/**
 * @jest-environment jsdom
 */
import './_mocks/luker-zh.js';
import { describe, test, expect, beforeEach, afterAll, jest } from '@jest/globals';
import { attachWorkbench } from '../../_wb-ctx.js';
import { installBrowserModuleContext, installDomReadyJQuery } from '../../util/browser-module-context.js';

const jqueryEnv = installDomReadyJQuery();
const baseLocaleCtx = globalThis.Luker.getContext();

const invalidateMock = jest.fn();
const persistCharSchemaMock = jest.fn(async () => true);
const removeCharSchemaMock = jest.fn(async () => true);
const saveSettingsMock = jest.fn(async () => ({ ok: true, status: 'saved' }));
const syncVectorsMock = jest.fn(async () => { throw new Error('vector down'); });
const commitGraphUiMock = jest.fn(async () => ({ skipped: false }));

let currentAvatar = 'alice.png';
let currentHasOverride = false;
let currentListExtensions = ['memory-graph'];
let disabledExtensions = [];
let extensionSettings = { disabledExtensions, memory_graph: {} };
let registeredWorkspaces = [];
let registeredAsk = [];
let registeredSuggest = [];
let registeredRegexProviders = [];
let subscribedEvents = [];
let toastrWarnSpy = jest.fn();
let toastrErrorSpy = jest.fn();

const eventTypes = {
    GENERATION_ENDED: 'generation_ended',
    GENERATION_STOPPED: 'generation_stopped',
};

const browserEnv = installBrowserModuleContext(() => attachWorkbench({
    ...baseLocaleCtx,
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('UNSET_VALUE'),
    },
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: currentAvatar, file_name: 'chat1' }),
    download: () => {},
    getFileText: async () => '',
    getStringHash: () => '',
    worldInfoEntry: {
        template: {},
        setGlobalSelection: async () => false,
    },
    extensionSettings,
    saveSettings: saveSettingsMock,
    saveSettingsDebounced: () => {},
    listExtensionNames: () => currentListExtensions,
    getCurrentChatId: () => 'chat1',
    eventTypes,
    eventSource: {
        on: (event, fn) => { subscribedEvents.push({ event, fn }); },
        removeListener: () => {},
    },
    regex: {
        ...baseLocaleCtx.regex,
        registerRegexProvider: (owner, fn) => {
            registeredRegexProviders.push({ owner, fn });
            return { refresh: () => {}, unregister: () => {} };
        },
    },
    registerExtensionApi: () => {},
    getExtensionApi: (name) => (name === 'memory-graph' ? {
        getSchemaScopeInfo: () => ({
            avatar: currentAvatar,
            hasAvatar: Boolean(currentAvatar),
            characterName: currentAvatar,
            hasOverride: currentHasOverride,
            scope: currentHasOverride ? 'character' : 'global',
            schema: [{ id: 'event', tableColumns: ['summary'] }],
        }),
        persistCharacterSchemaOverride: persistCharSchemaMock,
        removeCharacterSchemaOverride: removeCharSchemaMock,
        getCurrentInjection: () => null,
        getLastRecallProjection: async () => null,
        onStoreCommit: () => () => {},
        onInjectionChanged: () => () => {},
    } : null),
    workbench: {
        registerWorkspace: (def) => { registeredWorkspaces.push(def); return () => {}; },
        registerAskProvider: (def) => { registeredAsk.push(def); return () => {}; },
        registerSuggestRuleProvider: (def) => { registeredSuggest.push(def); return () => {}; },
    },
}));

const { createLukerSource } = await import('../../../public/scripts/extensions/memory-graph/lens/source-luker.js');
const { initMemoryLens } = await import('../../../public/scripts/extensions/memory-graph/lens/index.js');
const { mountMemoryLens } = await import('../../../public/scripts/extensions/memory-graph/lens/app.js');

function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

describe('lens index registration & source-luker fixes', () => {
    beforeEach(() => {
        if (typeof globalThis.structuredClone !== 'function') {
            globalThis.structuredClone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
        }
        invalidateMock.mockClear();
        persistCharSchemaMock.mockClear();
        removeCharSchemaMock.mockClear();
        saveSettingsMock.mockClear();
        syncVectorsMock.mockClear();
        commitGraphUiMock.mockClear();
        currentAvatar = 'alice.png';
        currentHasOverride = false;
        currentListExtensions = ['memory-graph'];
        disabledExtensions = [];
        extensionSettings = {
            disabledExtensions,
            memory_graph: {
                nodeTypeSchema: [{ id: 'event', tableColumns: ['summary'] }],
                autoCompressionEnabled: false,
                persistentInjectionMaxSeqDistance: 0,
                recallMethod: 'llm',
                ragDefaultPerTypeK: 0,
            },
        };
        registeredWorkspaces = [];
        registeredAsk = [];
        registeredSuggest = [];
        registeredRegexProviders = [];
        subscribedEvents = [];
        toastrWarnSpy = jest.fn();
        toastrErrorSpy = jest.fn();
        globalThis.toastr = { warning: toastrWarnSpy, error: toastrErrorSpy };
    });

    afterAll(() => {
        browserEnv.restore();
        jqueryEnv.restore();
    });

    test('initMemoryLens registers workspace, AskProvider, SuggestRuleProvider and starts background tasks', () => {
        initMemoryLens();
        expect(registeredWorkspaces.map(w => w.id)).toEqual(['memory']);
        expect(registeredAsk.map(a => a.id)).toEqual(['memory']);
        expect(registeredSuggest.map(s => s.id)).toEqual(['memory']);
        expect(registeredRegexProviders.map(p => p.owner)).toContain('memory-lens-tag-filter');
        expect(subscribedEvents.map(e => e.event)).toEqual(
            expect.arrayContaining([eventTypes.GENERATION_ENDED, eventTypes.GENERATION_STOPPED]),
        );
        expect(toastrWarnSpy).not.toHaveBeenCalled();
    });

    test('schema.write checks expectedAvatar and calls invalidateLatestRecallSnapshot', async () => {
        const source = createLukerSource({
            deps: {
                invalidateLatestRecallSnapshot: invalidateMock,
                getSettings: () => extensionSettings.memory_graph,
                getEffectiveSettings: (_ctx, s) => s,
            },
        });
        const readInfo = await source.schema.read();
        expect(readInfo.avatar).toBe('alice.png');
        expect(readInfo.globalSettings).toEqual({
            autoCompressionEnabled: false,
            persistentInjectionMaxSeqDistance: 0,
            recallMethod: 'llm',
            ragDefaultPerTypeK: 0,
        });

        await source.schema.write([{ id: 'event', tableColumns: ['summary'] }], {
            scope: 'character',
            expectedAvatar: 'alice.png',
        });
        expect(persistCharSchemaMock).toHaveBeenCalledTimes(1);
        expect(invalidateMock).toHaveBeenCalledTimes(1);

        currentAvatar = 'bob.png';
        await expect(source.schema.write([{ id: 'event', tableColumns: ['summary'] }], {
            scope: 'character',
            expectedAvatar: 'alice.png',
        })).rejects.toMatchObject({ code: 'character-changed' });
    });

    test('schema.write checks expectedAvatar when switching character override back to global, and schema.restore checks avatar when previous.scope is global', async () => {
        const source = createLukerSource({
            deps: {
                invalidateLatestRecallSnapshot: invalidateMock,
                getSettings: () => extensionSettings.memory_graph,
                getEffectiveSettings: (_ctx, s) => s,
            },
        });

        // 1) Switching Alice's character override back to global fails if active character switched to Bob
        currentAvatar = 'alice.png';
        currentHasOverride = true;
        currentAvatar = 'bob.png';
        await expect(source.schema.write([{ id: 'event', tableColumns: ['summary'] }], {
            scope: 'global',
            expectedAvatar: 'alice.png',
        })).rejects.toMatchObject({ code: 'character-changed' });
        expect(removeCharSchemaMock).not.toHaveBeenCalled();

        // 2) Write character override when Alice had no prior override -> previous.scope === 'global', previous.characterTypes === null
        currentAvatar = 'alice.png';
        currentHasOverride = false;
        const previous = await source.schema.write([{ id: 'event', tableColumns: ['summary'] }], {
            scope: 'character',
            expectedAvatar: 'alice.png',
        });
        expect(previous.scope).toBe('global');
        expect(previous.characterTypes).toBeNull();
        expect(previous.avatar).toBe('alice.png');

        // Switch to Bob (who has an override) and attempt restore -> must reject with character-changed and never delete Bob's override
        currentAvatar = 'bob.png';
        currentHasOverride = true;
        await expect(source.schema.restore(previous)).rejects.toMatchObject({ code: 'character-changed' });
        expect(removeCharSchemaMock).not.toHaveBeenCalled();
    });

    test('mountMemoryLens invalidates settings view when load() fails in catch branch', async () => {
        if (!globalThis.requestAnimationFrame) {
            globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
        }
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            let shouldFailLoad = false;
            let updateEveryValue = 2;
            const initialLoadDone = deferred();
            const readSettingsSpy = jest.fn(() => ({
                values: {
                    enabled: true,
                    autoExtractionEnabled: true,
                    autoCompressionEnabled: true,
                    recallEnabled: true,
                    recallMethod: 'llm',
                    recallInjectPosition: 1,
                    recallInjectDepth: 4,
                    recallInjectRole: 0,
                },
                options: {
                    connections: [],
                    presets: [],
                    embeddingProfiles: [],
                    rerankProfiles: [],
                    positions: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
                    roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
                    compressibleTypes: [],
                },
                advanced: {
                    values: { updateEvery: updateEveryValue, extractBatchTurns: 2, extractContextTurns: 2, extractExcludeRecentTurns: 0, extractMode: 'oneshot', llmVisibleRecentMessages: 5 },
                    defaults: {},
                    scope: 'global',
                    hasAvatar: false,
                    hasOverride: false,
                    avatar: '',
                    characterName: '',
                },
            }));

            const fakeSource = {
                load: jest.fn(async () => {
                    if (shouldFailLoad) {
                        const err = new Error('no chat');
                        err.code = 'no-chat';
                        throw err;
                    }
                    const payload = {
                        chatKey: 'c1',
                        chatLabel: 'Chat 1',
                        loadedAt: Date.now(),
                        nodes: [],
                        edges: [],
                        schema: { types: [] },
                        columnLabels: {},
                        injection: null,
                        lastRecall: null,
                        tokens: { current: null, entries: [] },
                    };
                    queueMicrotask(() => initialLoadDone.resolve());
                    return payload;
                }),
                settings: {
                    read: readSettingsSpy,
                    set: (_k, v) => v,
                    subscribe: () => () => {},
                },
                ops: {
                    status: () => '',
                    onStatus: () => () => {},
                    stats: () => ({ nodeCount: 0, edgeCount: 0, messageCount: 0, sourceMessageCount: 0, levelCount: { semantic: 0 } }),
                },
            };

            const host = document.createElement('div');
            document.body.appendChild(host);
            const lens = mountMemoryLens({ source: fakeSource, container: host, opts: { subview: 'settings' } });
            await initialLoadDone.promise;
            const callsBeforeFail = readSettingsSpy.mock.calls.length;
            expect(callsBeforeFail).toBeGreaterThanOrEqual(1);

            // Switch away from settings so settings.render() only reloads if invalidated
            lens.app.setState({ view: 'table' });
            shouldFailLoad = true;
            updateEveryValue = 7;
            await lens.reload();

            // Switching back to settings must re-read settings because load() catch invalidated views.settings
            lens.app.setState({ view: 'settings' });
            expect(readSettingsSpy).toHaveBeenCalledTimes(callsBeforeFail + 1);
            const summary = host.querySelector('[data-settings-section="extraction"] .luker-bsum');
            expect(summary.textContent).toContain('7');
            lens.destroy();
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('edit commit surfaces vector sync errors via onError / toast', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const onError = jest.fn();
            const source = createLukerSource({
                onError,
                deps: {
                    getChatKey: () => 'char:alice.png:chat1',
                    ensureStoreSyncedWithChat: async () => ({ version: 2, nodes: {}, edges: [] }),
                    commitGraphUiMutation: commitGraphUiMock,
                    syncGraphVectorsAfterMutation: syncVectorsMock,
                },
            });
            const edit = source.edit.forChat('char:alice.png:chat1');
            await edit.createNode({ type: 'event', title: 'Test', fields: { summary: 'Hello' } });
            expect(commitGraphUiMock).toHaveBeenCalledTimes(1);
            expect(onError).toHaveBeenCalledWith(expect.stringContaining('vector down'));
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('mountMemoryLens preserves cached model and surfaces toast on transient reload error', async () => {
        if (!globalThis.requestAnimationFrame) {
            globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
        }
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const hostToast = jest.fn();
        try {
            let failTransient = false;
            const initialLoadDone = deferred();
            const fakeSource = {
                load: jest.fn(async () => {
                    if (failTransient) {
                        const err = new Error('temporary IO error');
                        err.code = 'read-failed';
                        throw err;
                    }
                    const payload = {
                        chatKey: 'c1',
                        chatLabel: 'Chat 1',
                        loadedAt: Date.now(),
                        nodes: [{ id: 'n1', type: 'event', level: 'semantic', title: 'Kept node', fields: { summary: 'Still here' }, seq_to: 1, semantic_depth: 0 }],
                        edges: [],
                        schema: { types: [{ id: 'event', tableColumns: ['summary'] }] },
                        columnLabels: {},
                        injection: null,
                        lastRecall: null,
                        tokens: { current: null, entries: [] },
                    };
                    queueMicrotask(() => initialLoadDone.resolve());
                    return payload;
                }),
                settings: { read: () => ({ values: {}, options: { connections: [], presets: [], positions: {}, roles: {}, compressibleTypes: [] }, advanced: { values: {}, defaults: {} } }), subscribe: () => () => {} },
                ops: { status: () => '', onStatus: () => () => {}, stats: () => ({ nodeCount: 1, edgeCount: 0 }) },
            };
            const host = document.createElement('div');
            document.body.appendChild(host);
            const lens = mountMemoryLens({ source: fakeSource, container: host, hostApp: { toast: hostToast } });
            await initialLoadDone.promise;
            expect(lens.app.model()?.nodes.has('n1')).toBe(true);

            failTransient = true;
            await lens.reload();
            expect(lens.app.model()?.nodes.has('n1')).toBe(true);
            expect(hostToast).toHaveBeenCalledWith(expect.stringContaining('temporary IO error'), expect.objectContaining({ error: true }));
            lens.destroy();
        } finally {
            warnSpy.mockRestore();
        }
    });
});
