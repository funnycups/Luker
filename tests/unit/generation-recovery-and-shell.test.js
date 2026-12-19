import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { event_types, eventSource } from '../../public/scripts/events.js';
import {
    LUKER_RECOVERY_PREVIEW_ID,
    LUKER_SERVER_PERSISTENCE_APIS,
    createGenerationRecoveryController,
    shouldUseLukerServerPersistenceForType,
    summarizeLukerPersistTargetForDebug,
    supportsLukerServerPersistence,
} from '../../public/scripts/generation/recovery-client.js';
import {
    canUseFullscreenApi,
    canUseNativeImmersiveBridge,
    createNativeMobileShellController,
    getFullscreenElement,
    isRunningInLukerAndroidApp,
    isRunningInLukerHarmonyApp,
    setElementStylePriority,
} from '../../public/scripts/shell/native-mobile-shell.js';

function createFakeJQueryElement(initial = {}) {
    const attrs = new Map();
    const classes = new Set(initial.classes || []);
    const children = new Map();
    const state = {
        text: '',
        length: initial.length ?? 1,
        visible: initial.visible ?? false,
        triggered: [],
        removed: false,
        appended: [],
    };
    const el = {
        0: initial.node ?? { scrollIntoView: jest.fn() },
        length: state.length,
        find(selector) {
            if (!children.has(selector)) {
                children.set(selector, createFakeJQueryElement({ length: 0 }));
            }
            return children.get(selector);
        },
        append(child) {
            state.appended.push(child);
            if (child?.__idSelector) {
                children.set(child.__idSelector, child);
            }
            return el;
        },
        remove() {
            state.removed = true;
            if (el.__idSelector && el.__parentChildren) {
                el.__parentChildren.delete(el.__idSelector);
            }
            return el;
        },
        text(value) {
            if (value === undefined) return state.text;
            state.text = String(value);
            return el;
        },
        attr(name, value) {
            if (value === undefined) return attrs.get(name);
            attrs.set(name, String(value));
            return el;
        },
        toggleClass(name, force) {
            const shouldAdd = force === undefined ? !classes.has(name) : Boolean(force);
            if (shouldAdd) classes.add(name);
            else classes.delete(name);
            return el;
        },
        hasClass(name) {
            return classes.has(name);
        },
        is(selector) {
            if (selector === ':visible') return state.visible;
            return false;
        },
        not() {
            return el;
        },
        filter(selector) {
            return selector === ':visible' && state.visible ? el : createFakeJQueryElement({ length: 0 });
        },
        trigger(eventName) {
            state.triggered.push(eventName);
            return el;
        },
        __attrs: attrs,
        __classes: classes,
        __state: state,
        __children: children,
    };
    return el;
}

function createRecoveryHost(overrides = {}) {
    const state = {
        mainApi: 'textgenerationwebui',
        lastOpenAIGenerationId: 'openai-gen-1',
        lastOpenAIReplyPersisted: true,
        selectedGroup: undefined,
        groups: [],
        name2: 'Elena',
        chatMetadata: { integrity: 'tok-1', note: 'hi' },
        characters: [{ avatar: 'elena.png', chat: 'elena-chat-1', name: 'Elena' }],
        thisChid: '0',
        chatElement: createFakeJQueryElement({ length: 1 }),
        isSendPress: false,
        generating: false,
        currentChatId: 'chat-1',
        chat: [{ mes: 'Recovered reply', name: 'Elena', is_user: false }],
        chatTransitionEpoch: 1,
        ...overrides.state,
    };

    const calls = [];
    const createdNodes = [];
    const fakeJQuery = (markup) => {
        const node = createFakeJQueryElement({ length: 1 });
        node.__markup = String(markup);
        node.__idSelector = `#${LUKER_RECOVERY_PREVIEW_ID}`;
        node.__parentChildren = state.chatElement.__children;
        node.__children.set('.luker_preview_status', createFakeJQueryElement({ length: 1 }));
        node.__children.set('.luker_preview_text', createFakeJQueryElement({ length: 1 }));
        createdNodes.push(node);
        return node;
    };

    const host = {
        getMainApi: () => state.mainApi,
        getLastOpenAIGenerationId: () => state.lastOpenAIGenerationId,
        isLastOpenAIReplyPersistedByServer: () => state.lastOpenAIReplyPersisted,
        uuidv4: jest.fn(() => 'gen-uuid-123'),
        getSelectedGroup: () => state.selectedGroup,
        getGroups: () => state.groups,
        getName2: () => state.name2,
        getChatMetadata: () => state.chatMetadata,
        getCharacters: () => state.characters,
        getThisChid: () => state.thisChid,
        getChatElement: () => state.chatElement,
        getIsSendPress: () => state.isSendPress,
        isGenerating: () => state.generating,
        getCurrentChatId: () => state.currentChatId,
        getChat: () => state.chat,
        getChatTransitionEpoch: () => state.chatTransitionEpoch,
        reloadCurrentChat: jest.fn(async () => {
            calls.push('reloadCurrentChat');
            if (overrides.onReloadCurrentChat) {
                await overrides.onReloadCurrentChat(state);
            }
        }),
        extractMessageById: jest.fn((id) => calls.push(`extractMessageById:${id}`)),
        redrawMessageBubble: jest.fn((id) => calls.push(`redrawMessageBubble:${id}`)),
        saveChatConditional: jest.fn(async () => {
            calls.push('saveChatConditional');
        }),
        refreshChatWriteSnapshotsFromServer: jest.fn(async () => ({ existsOnServer: true })),
        playMessageSound: jest.fn(() => calls.push('playMessageSound')),
        notifyMessageComplete: jest.fn((text, name) => calls.push(`notifyMessageComplete:${name}:${text}`)),
        getThumbnailUrl: jest.fn((type, file) => `/thumb/${type}/${file}`),
        getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
        ...overrides.host,
    };

    return { state, calls, createdNodes, fakeJQuery, host };
}

const activeListeners = [];
function listen(eventName, fn) {
    eventSource.on(eventName, fn);
    activeListeners.push([eventName, fn]);
}

const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;
const originalJQuery = globalThis.$;
const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const originalHTMLElement = globalThis.HTMLElement;
const originalElement = globalThis.Element;
const originalEvent = globalThis.Event;
const originalKeyboardEvent = globalThis.KeyboardEvent;
const originalLocalStorage = globalThis.localStorage;

afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    while (activeListeners.length > 0) {
        const [eventName, fn] = activeListeners.pop();
        eventSource.removeListener(eventName, fn);
    }

    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;

    if (originalEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = originalEventSource;

    if (originalJQuery === undefined) delete globalThis.$;
    else globalThis.$ = originalJQuery;

    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;

    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;

    if (originalHTMLElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = originalHTMLElement;

    if (originalElement === undefined) delete globalThis.Element;
    else globalThis.Element = originalElement;

    if (originalEvent === undefined) delete globalThis.Event;
    else globalThis.Event = originalEvent;

    if (originalKeyboardEvent === undefined) delete globalThis.KeyboardEvent;
    else globalThis.KeyboardEvent = originalKeyboardEvent;

    if (originalLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = originalLocalStorage;
});

describe('generation recovery client', () => {
    test('exports persistence API helpers and target summarizer', () => {
        expect(LUKER_RECOVERY_PREVIEW_ID).toBe('luker_generation_recovery_preview');
        expect([...LUKER_SERVER_PERSISTENCE_APIS].sort()).toEqual([
            'kobold',
            'novel',
            'openai',
            'textgenerationwebui',
        ]);

        expect(supportsLukerServerPersistence('openai')).toBe(true);
        expect(supportsLukerServerPersistence('textgenerationwebui')).toBe(true);
        expect(supportsLukerServerPersistence('kobold')).toBe(true);
        expect(supportsLukerServerPersistence('novel')).toBe(true);
        expect(supportsLukerServerPersistence('koboldhorde')).toBe(false);

        expect(shouldUseLukerServerPersistenceForType('normal')).toBe(true);
        expect(shouldUseLukerServerPersistenceForType('regenerate')).toBe(true);
        expect(shouldUseLukerServerPersistenceForType('quiet')).toBe(false);
        expect(shouldUseLukerServerPersistenceForType('continue')).toBe(false);

        expect(summarizeLukerPersistTargetForDebug(null)).toBeNull();
        expect(summarizeLukerPersistTargetForDebug({ kind: 'group', id: 'g-1', extra: 'secret' })).toEqual({
            kind: 'group',
            id: 'g-1',
        });
        expect(summarizeLukerPersistTargetForDebug({
            kind: 'character',
            avatar_url: 'a.png',
            file_name: 'chat-a',
            chat_metadata: { private: true },
        })).toEqual({
            kind: 'character',
            avatar_url: 'a.png',
            file_name: 'chat-a',
        });
    });

    test('buildLukerGenerationRequestOptions injects uuidv4 and tracks generation meta', () => {
        jest.spyOn(console, 'debug').mockImplementation(() => {});
        const { state, host } = createRecoveryHost();
        const controller = createGenerationRecoveryController(host);

        expect(controller.buildLukerGenerationRequestOptions('quiet', 'textgenerationwebui')).toBeNull();
        expect(controller.buildLukerGenerationRequestOptions('normal', 'koboldhorde')).toBeNull();

        const options = controller.buildLukerGenerationRequestOptions('normal', 'textgenerationwebui');
        expect(host.uuidv4).toHaveBeenCalledTimes(1);
        expect(options).toEqual({
            job_id: 'gen-uuid-123',
            persist_target: {
                kind: 'character',
                avatar_url: 'elena.png',
                file_name: 'elena-chat-1',
                char_name: 'Elena',
                chat_metadata: { integrity: 'tok-1', note: 'hi' },
                integrity: 'tok-1',
            },
        });
        expect(controller.getLastGenerationId()).toBe('gen-uuid-123');
        expect(controller.getLastLukerGenerationIdForApi('textgenerationwebui')).toBe('gen-uuid-123');
        expect(controller.isLastLukerReplyPersistedByServerForApi('textgenerationwebui')).toBe(false);

        state.selectedGroup = 'grp-1';
        state.groups = [{ id: 'grp-1', chat_id: 'grp-chat-9' }];
        expect(controller.getLukerPersistTargetForCurrentChat()).toEqual({
            kind: 'group',
            id: 'grp-chat-9',
            char_name: 'Elena',
            chat_metadata: { integrity: 'tok-1', note: 'hi' },
            integrity: 'tok-1',
        });
    });

    test('applyLukerGenerationMetaFromHeaders tracks epoch, generation id, persistence, and openai delegation', () => {
        jest.spyOn(console, 'debug').mockImplementation(() => {});
        const { state, host } = createRecoveryHost();
        const controller = createGenerationRecoveryController(host);

        const initialEpoch = controller.getEpoch();
        controller.resetLukerGenerationState('textgenerationwebui');
        const nextEpoch = controller.getEpoch();
        expect(nextEpoch).toBe(initialEpoch + 1);

        const response = new Response('', {
            headers: {
                'x-luker-generation-id': 'srv-gen-42',
                'x-luker-server-persisted': '1',
            },
        });
        const cleanup = controller.applyLukerGenerationMetaFromHeaders('textgenerationwebui', response, {
            expectedEpoch: nextEpoch,
            expectedGenerationId: 'srv-gen-42',
        });
        expect(typeof cleanup).toBe('function');
        expect(controller.getLastGenerationId()).toBe('srv-gen-42');
        expect(controller.getLastLukerGenerationIdForApi('textgenerationwebui')).toBe('srv-gen-42');
        expect(controller.isLastLukerReplyPersistedByServerForApi('textgenerationwebui')).toBe(true);
        cleanup();

        const staleCleanup = controller.applyLukerGenerationMetaFromHeaders('textgenerationwebui', response, {
            expectedEpoch: initialEpoch,
        });
        expect(staleCleanup).toBeNull();

        expect(controller.getLastLukerGenerationIdForApi('openai')).toBe('openai-gen-1');
        expect(controller.isLastLukerReplyPersistedByServerForApi('openai')).toBe(true);
        expect(controller.getLastLukerGenerationIdForApi('koboldhorde')).toBe('');
        expect(controller.isLastLukerReplyPersistedByServerForApi('koboldhorde')).toBe(false);

        state.mainApi = 'openai';
        expect(controller.applyLukerGenerationMetaFromHeaders('openai', response)).toBeNull();
        controller.resetLukerGenerationState('openai');
        expect(controller.getEpoch()).toBe(nextEpoch);
    });

    test('queueReplayPersistedRecovery and drainPendingReplayPersistedRecovery enforce epoch and emit ordering', async () => {
        jest.spyOn(console, 'debug').mockImplementation(() => {});
        globalThis.localStorage = { getItem: () => null };
        const { state, calls, host } = createRecoveryHost();
        const controller = createGenerationRecoveryController(host);

        listen(event_types.GENERATION_ENDED, (len) => calls.push(`event:GENERATION_ENDED:${len}`));
        listen(event_types.MESSAGE_RECEIVED, (id, type) => calls.push(`event:MESSAGE_RECEIVED:${id}:${type}`));
        listen(event_types.CHARACTER_MESSAGE_RENDERED, (id, type) => calls.push(`event:CHARACTER_MESSAGE_RENDERED:${id}:${type}`));

        controller.applyLukerGenerationMetaForApi('textgenerationwebui', {
            generationId: 'req-77',
            persisted: true,
        });

        expect(controller.queueReplayPersistedRecovery('wrong-id')).toBe(false);
        expect(controller.queueReplayPersistedRecovery('req-77')).toBe(true);

        state.generating = true;
        expect(await controller.drainPendingReplayPersistedRecovery()).toBe(false);

        state.generating = false;
        expect(await controller.drainPendingReplayPersistedRecovery()).toBe(true);
        expect(calls).toEqual([
            'reloadCurrentChat',
            'extractMessageById:0',
            'redrawMessageBubble:0',
            'saveChatConditional',
            'event:GENERATION_ENDED:1',
            'event:MESSAGE_RECEIVED:0:normal',
            'event:CHARACTER_MESSAGE_RENDERED:0:normal',
            'playMessageSound',
            'notifyMessageComplete:Elena:Recovered reply',
        ]);

        calls.length = 0;
        expect(controller.queueReplayPersistedRecovery('req-77')).toBe(true);
        state.chatTransitionEpoch = 2;
        expect(await controller.drainPendingReplayPersistedRecovery()).toBe(false);
        expect(calls).toEqual([]);
    });

    test('finalizeLukerRecoveredGeneration cancels when chat changes during reload', async () => {
        const { calls, host } = createRecoveryHost({
            onReloadCurrentChat: (state) => {
                state.currentChatId = 'chat-switched';
            },
        });
        const controller = createGenerationRecoveryController(host);

        listen(event_types.GENERATION_ENDED, () => calls.push('event:GENERATION_ENDED'));

        await controller.finalizeLukerRecoveredGeneration('Final text', {
            expectedChatId: 'chat-1',
        });

        expect(calls).toEqual(['reloadCurrentChat']);
        expect(host.extractMessageById).not.toHaveBeenCalled();
        expect(host.saveChatConditional).not.toHaveBeenCalled();
        expect(host.playMessageSound).not.toHaveBeenCalled();
    });

    test('resolves globalThis.fetch, globalThis.EventSource, and globalThis.$ dynamically after creation', async () => {
        jest.useFakeTimers();
        jest.spyOn(console, 'debug').mockImplementation(() => {});
        globalThis.localStorage = { getItem: () => null };
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { createdNodes, fakeJQuery, calls, host } = createRecoveryHost();
        const controller = createGenerationRecoveryController(host);

        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/backends/chat-completions/jobs/active') {
                return {
                    ok: true,
                    json: async () => ({
                        jobs: [{ id: 'job-99', text: 'partial', status: 'running', last_seq: 3 }],
                    }),
                };
            }
            if (url === '/api/backends/chat-completions/jobs/status') {
                return {
                    ok: true,
                    json: async () => ({ text: 'done text', status: 'completed' }),
                };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const throwingEventSource = function FakeEventSource() {
            throw new Error('SSE blocked by proxy');
        };
        throwingEventSource.CLOSED = 2;

        globalThis.fetch = fetchMock;
        globalThis.EventSource = throwingEventSource;
        globalThis.$ = fakeJQuery;

        listen(event_types.GENERATION_ENDED, () => calls.push('event:GENERATION_ENDED'));

        await controller.startLukerGenerationRecovery();

        expect(fetchMock).toHaveBeenCalledWith(
            '/api/backends/chat-completions/jobs/active',
            expect.objectContaining({ method: 'POST' }),
        );
        expect(createdNodes).toHaveLength(1);
        expect(createdNodes[0].find('.luker_preview_text').text()).toBe('partial');
        expect(warnSpy).toHaveBeenCalledWith(
            'Failed to open SSE for recovery; falling back to poll',
            expect.any(Error),
        );

        await jest.advanceTimersByTimeAsync(1000);

        expect(fetchMock).toHaveBeenCalledWith(
            '/api/backends/chat-completions/jobs/status',
            expect.objectContaining({ method: 'POST' }),
        );
        expect(host.reloadCurrentChat).toHaveBeenCalledTimes(1);
        expect(host.extractMessageById).toHaveBeenCalledWith(0);
        expect(calls).toContain('event:GENERATION_ENDED');
        expect(createdNodes[0].__state.removed).toBe(true);
    });

    test('SSE CLOSED error tears down recovery and reloads chat without phantom completion events', async () => {
        const { fakeJQuery, calls, host } = createRecoveryHost();
        const controller = createGenerationRecoveryController(host);

        let createdSource = null;
        class FakeEventSource {
            static CLOSED = 2;
            constructor(url, options) {
                this.url = url;
                this.options = options;
                this.readyState = 1;
                this.listeners = new Map();
                this.close = jest.fn();
                createdSource = this;
            }
            addEventListener(type, fn) {
                this.listeners.set(type, fn);
            }
        }

        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({
                jobs: [{ id: 'job-sse-1', text: 'streamed', status: 'running', last_seq: 1 }],
            }),
        }));
        globalThis.EventSource = FakeEventSource;
        globalThis.$ = fakeJQuery;

        listen(event_types.GENERATION_ENDED, () => calls.push('event:GENERATION_ENDED'));

        await controller.startLukerGenerationRecovery();
        expect(createdSource.url).toBe('/api/backends/chat-completions/jobs/events-stream?id=job-sse-1&after_seq=1');
        expect(createdSource.options).toEqual({ withCredentials: true });

        createdSource.readyState = FakeEventSource.CLOSED;
        createdSource.onerror();
        await Promise.resolve();

        expect(createdSource.close).not.toHaveBeenCalled();
        expect(host.reloadCurrentChat).toHaveBeenCalledTimes(1);
        expect(calls).toEqual(['reloadCurrentChat']);
    });

    test('reconcileServerPersistedReply skips stale or missing snapshots and saves when null or existing', async () => {
        const { host } = createRecoveryHost();
        const controller = createGenerationRecoveryController(host);

        host.refreshChatWriteSnapshotsFromServer.mockResolvedValueOnce({ existsOnServer: true });
        await controller.reconcileServerPersistedReply(() => true);
        expect(host.saveChatConditional).not.toHaveBeenCalled();

        host.refreshChatWriteSnapshotsFromServer.mockResolvedValueOnce({ existsOnServer: false });
        await controller.reconcileServerPersistedReply(() => false);
        expect(host.saveChatConditional).not.toHaveBeenCalled();

        host.refreshChatWriteSnapshotsFromServer.mockResolvedValueOnce(null);
        await controller.reconcileServerPersistedReply(() => false);
        expect(host.saveChatConditional).toHaveBeenCalledTimes(1);
    });
});

function createFakeDomEnvironment({ windowExtras = {}, elementStates = {} } = {}) {
    class FakeHTMLElement {
        constructor(id) {
            this.id = id;
            const styles = new Map();
            this.style = {
                setProperty(prop, value, priority = '') {
                    styles.set(prop, { value, priority });
                },
                removeProperty(prop) {
                    styles.delete(prop);
                },
                get(prop) {
                    return styles.get(prop);
                },
            };
        }
    }
    class FakeElement {}
    class FakeEvent {
        constructor(type) {
            this.type = type;
        }
    }
    class FakeKeyboardEvent extends FakeEvent {
        constructor(type, init = {}) {
            super(type);
            Object.assign(this, init);
        }
    }

    const bodyClasses = new Set();
    const dispatchedEvents = [];
    const elementsById = new Map([
        ['sheld', new FakeHTMLElement('sheld')],
        ['chat', new FakeHTMLElement('chat')],
    ]);

    const documentElement = new FakeHTMLElement('html');
    const doc = {
        documentElement,
        body: {
            classList: {
                toggle(name, force) {
                    const shouldAdd = force === undefined ? !bodyClasses.has(name) : Boolean(force);
                    if (shouldAdd) bodyClasses.add(name);
                    else bodyClasses.delete(name);
                },
                contains(name) {
                    return bodyClasses.has(name);
                },
            },
        },
        getElementById: (id) => elementsById.get(id) || null,
        querySelector: (selector) => {
            if (selector === 'dialog[open]') {
                return elementStates.dialogOpen ? {} : null;
            }
            return null;
        },
        dispatchEvent: (event) => {
            dispatchedEvents.push(event);
            return true;
        },
        fullscreenElement: null,
        fullscreenEnabled: false,
    };

    const jqMap = new Map();
    const getJq = (selector) => {
        if (!jqMap.has(selector)) {
            jqMap.set(selector, createFakeJQueryElement({
                length: elementStates[selector]?.length ?? 0,
                visible: elementStates[selector]?.visible ?? false,
                classes: elementStates[selector]?.classes || [],
            }));
        }
        return jqMap.get(selector);
    };

    const win = {
        jQuery: getJq,
        ...windowExtras,
    };

    globalThis.HTMLElement = FakeHTMLElement;
    globalThis.Element = FakeElement;
    globalThis.Event = FakeEvent;
    globalThis.KeyboardEvent = FakeKeyboardEvent;
    globalThis.document = doc;
    globalThis.window = win;
    globalThis.$ = getJq;

    return {
        win,
        doc,
        documentElement,
        bodyClasses,
        dispatchedEvents,
        elementsById,
        getJq,
        FakeHTMLElement,
    };
}

describe('native mobile shell controller', () => {
    test('detects Android/Harmony runtime and native immersive bridge', () => {
        expect(isRunningInLukerAndroidApp(undefined)).toBe(false);
        expect(isRunningInLukerHarmonyApp(undefined)).toBe(false);
        expect(canUseNativeImmersiveBridge(undefined)).toBe(false);

        const harmonyNull = { LukerHarmony: null };
        expect(isRunningInLukerHarmonyApp(harmonyNull)).toBe(false);

        const androidOnly = { LukerAndroid: {} };
        expect(isRunningInLukerAndroidApp(androidOnly)).toBe(true);
        expect(canUseNativeImmersiveBridge(androidOnly)).toBe(false);

        const androidBridge = { LukerAndroid: { setImmersiveModeEnabled: jest.fn() } };
        expect(canUseNativeImmersiveBridge(androidBridge)).toBe(true);

        const harmonyBridge = { LukerHarmony: { setImmersiveModeEnabled: jest.fn() } };
        expect(isRunningInLukerHarmonyApp(harmonyBridge)).toBe(true);
        expect(canUseNativeImmersiveBridge(harmonyBridge)).toBe(true);
    });

    test('setElementStylePriority, getFullscreenElement, and canUseFullscreenApi behave cleanly', () => {
        const { doc, elementsById, win } = createFakeDomEnvironment();
        const sheld = elementsById.get('sheld');

        setElementStylePriority(sheld, 'top', '0', 'important');
        expect(sheld.style.get('top')).toEqual({ value: '0', priority: 'important' });

        setElementStylePriority(sheld, 'top', '');
        expect(sheld.style.get('top')).toBeUndefined();

        setElementStylePriority({}, 'top', '10px');

        expect(getFullscreenElement(doc)).toBeNull();
        doc.webkitFullscreenElement = sheld;
        expect(getFullscreenElement(doc)).toBe(sheld);

        expect(canUseFullscreenApi(doc, win)).toBe(false);
        doc.fullscreenEnabled = true;
        expect(canUseFullscreenApi(doc, win)).toBe(true);
        expect(canUseFullscreenApi(doc, { LukerAndroid: {} })).toBe(false);
        expect(canUseFullscreenApi(doc, { LukerHarmony: {} })).toBe(false);
    });

    test('Android fullscreen shim updates fullscreenElement, dispatches change events, and syncs native bridge', async () => {
        const setImmersiveModeEnabledWithSource = jest.fn();
        const { doc, documentElement, bodyClasses, dispatchedEvents, elementsById, getJq } = createFakeDomEnvironment({
            windowExtras: {
                LukerAndroid: {
                    setImmersiveModeEnabled: jest.fn(),
                    setImmersiveModeEnabledWithSource,
                },
            },
            elementStates: {
                '#immersive_mode_toggle': { length: 1 },
                '#immersiveModeIcon': { length: 1, classes: ['drawer-icon'] },
                '#immersiveModeLabel': { length: 1 },
            },
        });

        const powerUser = {
            immersive_mode_keep_top_bar: true,
            immersive_mode_last_state: false,
        };
        const saveSettingsDebounced = jest.fn();
        const syncNativeSystemBarsColor = jest.fn();

        const shell = createNativeMobileShellController({
            getPowerUser: () => powerUser,
            saveSettingsDebounced,
            syncNativeSystemBarsColor,
            getThisChid: () => undefined,
            getSelectedGroup: () => undefined,
            closeCurrentChat: jest.fn(),
        });

        shell.installAndroidFullscreenApiShim();

        expect(doc.fullscreenEnabled).toBe(true);
        expect(doc.fullscreenElement).toBeNull();

        await globalThis.Element.prototype.requestFullscreen.call(documentElement);

        expect(shell.getIsImmersiveModeEnabled()).toBe(true);
        expect(doc.fullscreenElement).toBe(documentElement);
        expect(bodyClasses.has('luker-immersive-mode')).toBe(true);
        expect(bodyClasses.has('luker-immersive-keep-top-bar')).toBe(true);
        expect(setImmersiveModeEnabledWithSource).toHaveBeenCalledWith(true, 'fullscreen_api');
        expect(elementsById.get('sheld').style.get('top')).toEqual({ value: '0', priority: 'important' });
        expect(elementsById.get('chat').style.get('max-height')).toEqual({
            value: 'calc(var(--doc-height) - var(--bottomFormBlockSize))',
            priority: 'important',
        });
        expect(syncNativeSystemBarsColor).toHaveBeenCalledTimes(1);
        expect(powerUser.immersive_mode_last_state).toBe(true);
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);
        expect(getJq('#immersive_mode_toggle').attr('aria-pressed')).toBe('true');
        expect(dispatchedEvents.map((e) => e.type)).toEqual([
            'fullscreenchange',
            'webkitfullscreenchange',
            'mozfullscreenchange',
            'MSFullscreenChange',
        ]);

        dispatchedEvents.length = 0;
        await doc.exitFullscreen();

        expect(shell.getIsImmersiveModeEnabled()).toBe(false);
        expect(doc.fullscreenElement).toBeNull();
        expect(bodyClasses.has('luker-immersive-mode')).toBe(false);
        expect(elementsById.get('sheld').style.get('top')).toBeUndefined();
        expect(setImmersiveModeEnabledWithSource).toHaveBeenCalledWith(false, 'fullscreen_api');
        expect(dispatchedEvents.map((e) => e.type)).toContain('fullscreenchange');
    });

    test('installWindowNativeHooks wires native immersive callback and __lukerHandleBack priority', async () => {
        const elementStates = {
            '#dialogue_popup, #select_chat_popup, #character_popup, #dialogue_del_mes_cancel': { visible: false },
            '#left-nav-panel': { classes: [] },
            '#right-nav-panel': { classes: [] },
            '#leftNavDrawerIcon': { length: 1 },
            '#rightNavDrawerIcon': { length: 1 },
        };
        const { win, bodyClasses, dispatchedEvents, getJq } = createFakeDomEnvironment({ elementStates });

        let thisChid = undefined;
        let selectedGroup = undefined;
        const closeCurrentChat = jest.fn();
        const saveSettingsDebounced = jest.fn();
        const powerUser = { immersive_mode_keep_top_bar: false, immersive_mode_last_state: false };

        const shell = createNativeMobileShellController({
            getPowerUser: () => powerUser,
            saveSettingsDebounced,
            syncNativeSystemBarsColor: jest.fn(),
            getThisChid: () => thisChid,
            getSelectedGroup: () => selectedGroup,
            closeCurrentChat,
        });

        shell.installWindowNativeHooks();

        win.__lukerSetImmersiveModeFromNative(true);
        await Promise.resolve();
        expect(shell.getIsImmersiveModeEnabled()).toBe(true);
        expect(bodyClasses.has('luker-immersive-mode')).toBe(true);
        expect(saveSettingsDebounced).not.toHaveBeenCalled();

        // Welcome screen: unhandled
        expect(win.__lukerHandleBack()).toBe('unhandled');

        // Active chat: closes chat and consumes back press
        thisChid = '0';
        expect(win.__lukerHandleBack()).toBe('consumed');
        expect(closeCurrentChat).toHaveBeenCalledTimes(1);

        // Open drawer: clicks drawer icon
        getJq('#left-nav-panel').toggleClass('openDrawer', true);
        expect(win.__lukerHandleBack()).toBe('consumed');
        expect(getJq('#leftNavDrawerIcon').__state.triggered).toEqual(['click']);

        // Visible popup: dispatches Escape keydown
        getJq('#dialogue_popup, #select_chat_popup, #character_popup, #dialogue_del_mes_cancel').__state.visible = true;
        expect(win.__lukerHandleBack()).toBe('consumed');
        expect(dispatchedEvents.at(-1)).toMatchObject({ type: 'keydown', key: 'Escape', code: 'Escape' });

        // Missing jQuery: noop
        delete win.jQuery;
        expect(win.__lukerHandleBack()).toBe('noop');
    });
});
