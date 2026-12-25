/**
 * @jest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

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
import {
    appRuntimeState,
    resetAllRuntimeStores,
    setChat,
    setChatMetadata,
    setCharacters,
    setIsSendPress,
    setMainApi,
    setName2,
    setThisChid,
} from '../../public/scripts/state/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

loadRealJQuery();

function createRecoveryHost(overrides = {}) {
    document.body.innerHTML = '<div id="chat"></div>';
    const chatElement = $('#chat');
    const initial = {
        mainApi: 'textgenerationwebui',
        lastOpenAIGenerationId: 'openai-gen-1',
        lastOpenAIReplyPersisted: true,
        selectedGroup: undefined,
        groups: [],
        name2: 'Elena',
        chatMetadata: { integrity: 'tok-1', note: 'hi' },
        characters: [{ avatar: 'elena.png', chat: 'elena-chat-1', name: 'Elena' }],
        thisChid: '0',
        chatElement,
        isSendPress: false,
        generating: false,
        currentChatId: 'chat-1',
        chat: [{ mes: 'Recovered reply', name: 'Elena', is_user: false }],
        chatTransitionEpoch: 1,
        ...overrides.state,
    };

    setMainApi(initial.mainApi);
    setName2(initial.name2);
    setChatMetadata(initial.chatMetadata);
    setCharacters(initial.characters);
    setThisChid(initial.thisChid);
    setIsSendPress(initial.isSendPress);
    setChat(initial.chat);

    const state = {
        get mainApi() { return appRuntimeState.generationRuntime.main_api; },
        set mainApi(v) { setMainApi(v); },
        lastOpenAIGenerationId: initial.lastOpenAIGenerationId,
        lastOpenAIReplyPersisted: initial.lastOpenAIReplyPersisted,
        selectedGroup: initial.selectedGroup,
        groups: initial.groups,
        get name2() { return appRuntimeState.chatSession.name2; },
        set name2(v) { setName2(v); },
        get chatMetadata() { return appRuntimeState.chatSession.chat_metadata; },
        set chatMetadata(v) { setChatMetadata(v); },
        get characters() { return appRuntimeState.characterCatalog.characters; },
        set characters(v) { setCharacters(v); },
        get thisChid() { return appRuntimeState.characterCatalog.this_chid; },
        set thisChid(v) { setThisChid(v); },
        chatElement: initial.chatElement,
        get isSendPress() { return appRuntimeState.generationRuntime.is_send_press; },
        set isSendPress(v) { setIsSendPress(v); },
        generating: initial.generating,
        currentChatId: initial.currentChatId,
        get chat() { return appRuntimeState.chatSession.chat; },
        set chat(v) { setChat(v); },
        chatTransitionEpoch: initial.chatTransitionEpoch,
    };

    const calls = [];
    const host = {
        getLastOpenAIGenerationId: () => state.lastOpenAIGenerationId,
        isLastOpenAIReplyPersistedByServer: () => state.lastOpenAIReplyPersisted,
        uuidv4: jest.fn(() => 'gen-uuid-123'),
        getSelectedGroup: () => state.selectedGroup,
        getGroups: () => state.groups,
        getChatElement: () => state.chatElement,
        isGenerating: () => state.generating,
        getCurrentChatId: () => state.currentChatId,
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

    return { state, calls, host };
}

const activeListeners = [];
function listen(eventName, fn) {
    eventSource.on(eventName, fn);
    activeListeners.push([eventName, fn]);
}

const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;
const realJQuery = window.jQuery;

beforeEach(() => {
    resetAllRuntimeStores();
    document.body.className = '';
    document.body.innerHTML = '';
    window.jQuery = realJQuery;
    window.$ = realJQuery;
    globalThis.jQuery = realJQuery;
    globalThis.$ = realJQuery;
    delete window.LukerAndroid;
    delete window.LukerHarmony;
    delete window.__lukerSetImmersiveModeFromNative;
    delete window.__lukerHandleBack;
    delete document.webkitFullscreenElement;
    delete document.fullscreenElement;
    delete document.fullscreenEnabled;
});

afterEach(() => {
    resetAllRuntimeStores();
    jest.useRealTimers();
    jest.restoreAllMocks();
    localStorage.clear();
    while (activeListeners.length > 0) {
        const [eventName, fn] = activeListeners.pop();
        eventSource.removeListener(eventName, fn);
    }

    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;

    if (originalEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = originalEventSource;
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

        const headerValues = new Map([
            ['x-luker-generation-id', 'srv-gen-42'],
            ['x-luker-server-persisted', '1'],
        ]);
        const response = {
            headers: {
                get: (name) => headerValues.get(String(name).toLowerCase()) ?? null,
            },
        };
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

    test('renders recovery preview into real DOM and falls back to polling when EventSource fails', async () => {
        jest.useFakeTimers();
        jest.spyOn(console, 'debug').mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { calls, host } = createRecoveryHost();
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

        const throwingEventSource = function ThrowingEventSource() {
            throw new Error('SSE blocked by proxy');
        };
        throwingEventSource.CLOSED = 2;

        globalThis.fetch = fetchMock;
        globalThis.EventSource = throwingEventSource;

        listen(event_types.GENERATION_ENDED, () => calls.push('event:GENERATION_ENDED'));

        await controller.startLukerGenerationRecovery();

        expect(fetchMock).toHaveBeenCalledWith(
            '/api/backends/chat-completions/jobs/active',
            expect.objectContaining({ method: 'POST' }),
        );
        const previewEl = document.getElementById(LUKER_RECOVERY_PREVIEW_ID);
        expect(previewEl).not.toBeNull();
        expect(previewEl.querySelector('.luker_preview_text')?.textContent).toBe('partial');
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
        expect(document.getElementById(LUKER_RECOVERY_PREVIEW_ID)).toBeNull();
    });

    test('SSE CLOSED error tears down recovery and reloads chat without phantom completion events', async () => {
        const { calls, host } = createRecoveryHost();
        const controller = createGenerationRecoveryController(host);

        let createdSource = null;
        class StubEventSource {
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
        globalThis.EventSource = StubEventSource;

        listen(event_types.GENERATION_ENDED, () => calls.push('event:GENERATION_ENDED'));

        await controller.startLukerGenerationRecovery();
        expect(createdSource.url).toBe('/api/backends/chat-completions/jobs/events-stream?id=job-sse-1&after_seq=1');
        expect(createdSource.options).toEqual({ withCredentials: true });
        expect(document.getElementById(LUKER_RECOVERY_PREVIEW_ID)).not.toBeNull();

        createdSource.readyState = StubEventSource.CLOSED;
        createdSource.onerror();
        await Promise.resolve();

        expect(createdSource.close).not.toHaveBeenCalled();
        expect(host.reloadCurrentChat).toHaveBeenCalledTimes(1);
        expect(calls).toEqual(['reloadCurrentChat']);
        expect(document.getElementById(LUKER_RECOVERY_PREVIEW_ID)).toBeNull();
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

    test('setElementStylePriority, getFullscreenElement, and canUseFullscreenApi behave cleanly on real DOM nodes', () => {
        document.body.innerHTML = '<div id="sheld"></div><div id="chat"></div>';
        const sheld = document.getElementById('sheld');

        setElementStylePriority(sheld, 'top', '0', 'important');
        expect(sheld.style.getPropertyValue('top')).toBe('0px');
        expect(sheld.style.getPropertyPriority('top')).toBe('important');

        setElementStylePriority(sheld, 'top', '');
        expect(sheld.style.getPropertyValue('top')).toBe('');

        setElementStylePriority({}, 'top', '10px');

        expect(getFullscreenElement(document)).toBeNull();
        Object.defineProperty(document, 'webkitFullscreenElement', {
            configurable: true,
            value: sheld,
        });
        expect(getFullscreenElement(document)).toBe(sheld);

        Object.defineProperty(document, 'fullscreenEnabled', {
            configurable: true,
            value: false,
        });
        expect(canUseFullscreenApi(document, window)).toBe(false);
        Object.defineProperty(document, 'fullscreenEnabled', {
            configurable: true,
            value: true,
        });
        expect(canUseFullscreenApi(document, window)).toBe(true);
        expect(canUseFullscreenApi(document, { LukerAndroid: {} })).toBe(false);
        expect(canUseFullscreenApi(document, { LukerHarmony: {} })).toBe(false);
    });

    test('Android fullscreen shim updates fullscreenElement, dispatches change events, and syncs native bridge', async () => {
        document.body.innerHTML = `
            <div id="sheld"></div>
            <div id="chat"></div>
            <button id="immersive_mode_toggle">
                <i id="immersiveModeIcon" class="drawer-icon"></i>
                <span id="immersiveModeLabel"></span>
            </button>
        `;
        const setImmersiveModeEnabledWithSource = jest.fn();
        window.LukerAndroid = {
            setImmersiveModeEnabled: jest.fn(),
            setImmersiveModeEnabledWithSource,
        };

        const dispatchedEvents = [];
        for (const name of ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange']) {
            document.addEventListener(name, (event) => dispatchedEvents.push(event.type));
        }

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
            getSelectedGroup: () => undefined,
            closeCurrentChat: jest.fn(),
        });

        shell.installAndroidFullscreenApiShim();

        expect(document.fullscreenEnabled).toBe(true);
        expect(document.fullscreenElement).toBeNull();

        await Element.prototype.requestFullscreen.call(document.documentElement);

        const sheld = document.getElementById('sheld');
        const chatEl = document.getElementById('chat');
        expect(shell.getIsImmersiveModeEnabled()).toBe(true);
        expect(document.fullscreenElement).toBe(document.documentElement);
        expect(document.body.classList.contains('luker-immersive-mode')).toBe(true);
        expect(document.body.classList.contains('luker-immersive-keep-top-bar')).toBe(true);
        expect(setImmersiveModeEnabledWithSource).toHaveBeenCalledWith(true, 'fullscreen_api');
        expect(sheld.style.getPropertyPriority('top')).toBe('important');
        expect(chatEl.style.getPropertyPriority('max-height')).toBe('important');
        expect(syncNativeSystemBarsColor).toHaveBeenCalledTimes(1);
        expect(powerUser.immersive_mode_last_state).toBe(true);
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);
        expect(document.getElementById('immersive_mode_toggle').getAttribute('aria-pressed')).toBe('true');
        expect(dispatchedEvents).toEqual([
            'fullscreenchange',
            'webkitfullscreenchange',
            'mozfullscreenchange',
            'MSFullscreenChange',
        ]);

        dispatchedEvents.length = 0;
        await document.exitFullscreen();

        expect(shell.getIsImmersiveModeEnabled()).toBe(false);
        expect(document.fullscreenElement).toBeNull();
        expect(document.body.classList.contains('luker-immersive-mode')).toBe(false);
        expect(sheld.style.getPropertyValue('top')).toBe('');
        expect(setImmersiveModeEnabledWithSource).toHaveBeenCalledWith(false, 'fullscreen_api');
        expect(dispatchedEvents).toContain('fullscreenchange');
    });

    test('installWindowNativeHooks wires native immersive callback and __lukerHandleBack priority', async () => {
        document.body.innerHTML = `
            <div id="left-nav-panel"></div>
            <div id="right-nav-panel"></div>
            <button id="leftNavDrawerIcon"></button>
            <button id="rightNavDrawerIcon"></button>
            <div id="dialogue_popup" style="display: none;"></div>
            <dialog id="modal_dialog"></dialog>
        `;

        const keydownEvents = [];
        document.addEventListener('keydown', (event) => keydownEvents.push(event));

        let leftIconClicks = 0;
        $('#leftNavDrawerIcon').on('click', () => {
            leftIconClicks += 1;
        });

        let selectedGroup = undefined;
        const closeCurrentChat = jest.fn();
        const saveSettingsDebounced = jest.fn();
        const powerUser = { immersive_mode_keep_top_bar: false, immersive_mode_last_state: false };

        const shell = createNativeMobileShellController({
            getPowerUser: () => powerUser,
            saveSettingsDebounced,
            syncNativeSystemBarsColor: jest.fn(),
            getSelectedGroup: () => selectedGroup,
            closeCurrentChat,
        });

        shell.installWindowNativeHooks();

        window.__lukerSetImmersiveModeFromNative(true);
        await Promise.resolve();
        expect(shell.getIsImmersiveModeEnabled()).toBe(true);
        expect(document.body.classList.contains('luker-immersive-mode')).toBe(true);
        expect(saveSettingsDebounced).not.toHaveBeenCalled();

        // Welcome screen: unhandled
        expect(window.__lukerHandleBack()).toBe('unhandled');

        // Active chat: closes chat and consumes back press
        setThisChid('0');
        expect(window.__lukerHandleBack()).toBe('consumed');
        expect(closeCurrentChat).toHaveBeenCalledTimes(1);

        // Open drawer: clicks drawer icon
        document.getElementById('left-nav-panel').classList.add('openDrawer');
        expect(window.__lukerHandleBack()).toBe('consumed');
        expect(leftIconClicks).toBe(1);

        // Open dialog: dispatches Escape keydown
        document.getElementById('modal_dialog').setAttribute('open', '');
        expect(window.__lukerHandleBack()).toBe('consumed');
        expect(keydownEvents.at(-1)?.key).toBe('Escape');
        expect(keydownEvents.at(-1)?.code).toBe('Escape');

        // Missing jQuery: noop
        delete window.jQuery;
        expect(window.__lukerHandleBack()).toBe('noop');
    });

    test('__lukerHandleBack cancels registered popups directly without leaking synthetic Escape to drawers and protects non-dialog overlays before closing chat', async () => {
        const {
            openNativePopupDialog,
            registerOpenPopupDialog,
            unregisterOpenPopupDialog,
        } = await import('../../public/scripts/lib/popup-dialog.js');
        const { createLukerSelect } = await import('../../public/scripts/lens-shared/select.js');
        const { confirmDialog } = await import('../../public/scripts/lens-shared/ui.js');
        const { openImageLightbox } = await import('../../public/scripts/lens-shared/image-attachments.js');

        document.body.innerHTML = `
            <div id="left-nav-panel"></div>
            <div id="right-nav-panel"></div>
            <div id="ext_drawer" class="drawer-content openDrawer" style="display: block;"></div>
        `;
        // Ensure jQuery :visible sees the open drawer
        const extDrawer = document.getElementById('ext_drawer');
        Object.defineProperty(extDrawer, 'offsetWidth', { value: 300, configurable: true });
        Object.defineProperty(extDrawer, 'offsetHeight', { value: 400, configurable: true });

        const closeCurrentChat = jest.fn();
        const shell = createNativeMobileShellController({
            getPowerUser: () => ({ immersive_mode_keep_top_bar: false, immersive_mode_last_state: false }),
            saveSettingsDebounced: jest.fn(),
            syncNativeSystemBarsColor: jest.fn(),
            getSelectedGroup: () => undefined,
            closeCurrentChat,
        });
        shell.installWindowNativeHooks();
        setThisChid('0');

        const leakedEscapes = [];
        const onLeak = (event) => {
            if (event.key === 'Escape') leakedEscapes.push(event);
        };
        document.addEventListener('keydown', onLeak);

        try {
            // 1. Registered Popup-like dialog with onCancel closes directly without dispatching Escape to underlying drawer
            const popupDlg = document.createElement('dialog');
            popupDlg.setAttribute('open', '');
            const innerSelect = createLukerSelect({
                options: [{ value: '1', label: 'One' }, { value: '2', label: 'Two' }],
                value: '1',
            });
            popupDlg.appendChild(innerSelect);
            document.body.appendChild(popupDlg);

            let popupCancelled = false;
            registerOpenPopupDialog(popupDlg, {
                onCancel: () => {
                    popupCancelled = true;
                    popupDlg.removeAttribute('open');
                    unregisterOpenPopupDialog(popupDlg);
                    popupDlg.remove();
                    return true;
                },
            });

            // Open child select inside popup: 1st back closes select, keeps popup open
            innerSelect.trigger.click();
            expect(popupDlg.querySelector('.luker-select-panel')).not.toBeNull();
            expect(window.__lukerHandleBack()).toBe('consumed');
            expect(popupDlg.querySelector('.luker-select-panel')).toBeNull();
            expect(popupCancelled).toBe(false);

            // 2nd back cancels popup directly without leaking synthetic Escape to document
            leakedEscapes.length = 0;
            expect(window.__lukerHandleBack()).toBe('consumed');
            expect(popupCancelled).toBe(true);
            expect(leakedEscapes).toHaveLength(0);

            // 2. Blocking openNativePopupDialog consumes back press without closing or leaking
            const blocking = openNativePopupDialog({
                content: document.createElement('div'),
                canDismiss: () => false,
            });
            expect(window.__lukerHandleBack()).toBe('consumed');
            expect(blocking.isClosed()).toBe(false);
            expect(leakedEscapes).toHaveLength(0);
            expect(closeCurrentChat).not.toHaveBeenCalled();
            blocking.close();

            // Hide drawer so subsequent overlay checks verify we do NOT fall through to closeCurrentChat()
            extDrawer.classList.remove('openDrawer');
            extDrawer.style.display = 'none';

            // 3. Non-<dialog> luker-select panel closes instead of closing chat
            const bodySelect = createLukerSelect({
                options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
                value: 'a',
            });
            document.body.appendChild(bodySelect);
            bodySelect.trigger.click();
            expect(document.querySelector('.luker-select-panel')).not.toBeNull();
            expect(window.__lukerHandleBack()).toBe('consumed');
            expect(document.querySelector('.luker-select-panel')).toBeNull();
            expect(closeCurrentChat).not.toHaveBeenCalled();

            // 4. confirmDialog (.lw-dialog-backdrop) closes instead of closing chat
            const confirmPromise = confirmDialog(document.body, { title: 'Confirm action' });
            expect(document.querySelector('.lw-dialog-backdrop')).not.toBeNull();
            expect(window.__lukerHandleBack()).toBe('consumed');
            expect(await confirmPromise).toBe(false);
            expect(document.querySelector('.lw-dialog-backdrop')).toBeNull();
            expect(closeCurrentChat).not.toHaveBeenCalled();

            // 5. Image attachment lightbox (.lw-att-lightbox) closes instead of closing chat
            openImageLightbox('data:image/png;base64,AAAA');
            expect(document.querySelector('.lw-att-lightbox')).not.toBeNull();
            expect(window.__lukerHandleBack()).toBe('consumed');
            expect(document.querySelector('.lw-att-lightbox')).toBeNull();
            expect(closeCurrentChat).not.toHaveBeenCalled();

            // 6. Tag suggestions, select context menu, and CardApp Studio consume back press instead of closing chat
            for (const setup of [
                () => {
                    const el = document.createElement('div');
                    el.className = 'luker-tag-suggestions';
                    document.body.appendChild(el);
                    return () => el.remove();
                },
                () => {
                    const el = document.createElement('div');
                    el.className = 'luker-select-ctx-menu';
                    document.body.appendChild(el);
                    return () => el.remove();
                },
                () => {
                    document.body.classList.add('card-app-studio-active');
                    return () => document.body.classList.remove('card-app-studio-active');
                },
            ]) {
                const cleanup = setup();
                leakedEscapes.length = 0;
                expect(window.__lukerHandleBack()).toBe('consumed');
                expect(leakedEscapes).toHaveLength(1);
                expect(closeCurrentChat).not.toHaveBeenCalled();
                cleanup();
            }

            // 7. Once all overlays are gone, back press closes current chat
            expect(window.__lukerHandleBack()).toBe('consumed');
            expect(closeCurrentChat).toHaveBeenCalledTimes(1);
        } finally {
            document.removeEventListener('keydown', onLeak);
        }
    });
});
