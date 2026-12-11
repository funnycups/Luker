/**
 * @jest-environment jsdom
 */
import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { EventEmitter } from '../public/lib/eventemitter.js';
import { createActivityGuardRegistry } from '../public/scripts/activity-guard.js';
import {
    cleanGenerationPreviewText,
    createMobileKeepAliveController,
} from '../public/scripts/lib/mobile-keep-alive-controller.js';
import {
    getActiveKeepAliveMode,
    getKeepAlivePlatform,
    hasIOSGenerationStatusBridge,
    initKeepAlive,
    setKeepAliveMode,
    updateIOSGenerationStatus,
} from '../public/scripts/luker-keep-alive.js';

const EVENT_TYPES = {
    CHAT_CHANGED: 'chat_id_changed',
    GENERATION_STARTED: 'generation_started',
    GENERATION_AFTER_COMMANDS: 'generation_after_commands',
    STREAM_TOKEN_RECEIVED: 'stream_token_received',
    MESSAGE_RECEIVED: 'message_received',
    IMPERSONATE_READY: 'impersonate_ready',
    GENERATION_STOPPED: 'generation_stopped',
};

function makeJQueryChain(overrides = {}) {
    const chain = { length: 0, is: () => false, hasClass: () => false };
    for (const method of [
        'on', 'off', 'one', 'val', 'text', 'html', 'attr', 'prop', 'css',
        'addClass', 'removeClass', 'toggleClass', 'show', 'hide', 'toggle',
        'append', 'prepend', 'empty', 'remove', 'find', 'closest', 'children',
        'parent', 'filter', 'first', 'last', 'eq', 'each', 'trigger', 'focus',
        'blur', 'click', 'data',
    ]) {
        chain[method] = () => chain;
    }
    return Object.assign(chain, overrides);
}

describe('iOS Live Activity and keep-alive state machine', () => {
    let registry;
    let eventSource;
    let powerUser;
    let characters;
    let chat;
    let pipViewStatus;
    let setGenerationActive;
    let updateGenerationStatus;
    let controller;
    let cleanupHooks;

    function createController(overrides = {}) {
        const jqChain = makeJQueryChain();
        return createMobileKeepAliveController({
            getPowerUser: () => powerUser,
            getCharacters: () => characters,
            getChat: () => chat,
            getThisChid: () => 0,
            getName2: () => 'FallbackName',
            getThumbnailUrl: () => '',
            eventSource,
            getEventTypes: () => EVENT_TYPES,
            saveSettingsDebounced: () => {},
            isMobile: () => true,
            shouldSendOnEnter: () => false,
            getActiveKeepAliveMode,
            getKeepAlivePlatform,
            hasNativeKeepAliveBridge: () => Boolean(window.LukerIOS),
            initKeepAlive,
            isKeepAliveSupported: () => getKeepAlivePlatform() !== 'unsupported',
            isPipWindowOpen: () => false,
            onKeepAliveStateChanged: () => {},
            setKeepAliveMode,
            setPipPrimingEnabled: () => {},
            getPipViewStatus: () => pipViewStatus,
            updatePipView: ({ status }) => {
                if (status) pipViewStatus = status;
            },
            updateIOSGenerationStatus,
            hasActiveSource: registry.hasActiveSource,
            hasKeepAliveHold: registry.hasKeepAliveHold,
            subscribeActivityGuard: registry.subscribeActivityGuard,
            syncMobileKeepAliveCheckbox: () => {},
            t: (s, ...v) => (Array.isArray(s) ? String.raw(s, ...v) : String(s)),
            getJQuery: () => () => jqChain,
            getDocument: () => document,
            getToastr: () => ({ warning: jest.fn(), error: jest.fn() }),
            ...overrides,
        });
    }

    function installIOSBridge() {
        setGenerationActive = jest.fn();
        updateGenerationStatus = jest.fn();
        window.LukerIOS = {
            setGenerationActive,
            updateGenerationStatus,
        };
        initKeepAlive();
    }

    beforeEach(() => {
        cleanupHooks = [];
        registry = createActivityGuardRegistry();
        eventSource = new EventEmitter();
        powerUser = {
            luker_mobile_keep_alive_android_enabled: false,
            luker_mobile_keep_alive_harmony_enabled: false,
            luker_mobile_keep_alive_ios_enabled: true,
            luker_mobile_keep_alive_web_audio_enabled: false,
            luker_mobile_keep_alive_web_pip_enabled: false,
        };
        characters = [{ name: 'Seraphina', avatar: 'seraphina.png' }];
        chat = [];
        pipViewStatus = 'idle';
        controller = null;
        delete window.LukerIOS;
        delete window.LukerAndroid;
        delete window.LukerHarmony;
    });

    afterEach(async () => {
        controller?.cancelScopedKeepAliveDeactivateTimer?.();
        try {
            await setKeepAliveMode('off');
        } catch (_) {
            /* noop */
        }
        for (const cleanup of cleanupHooks.reverse()) {
            cleanup();
        }
        delete window.LukerIOS;
        initKeepAlive();
        jest.useRealTimers();
        jest.restoreAllMocks();
        const leftover = registry.getActiveActivities();
        if (leftover.length > 0) {
            throw new Error(`Leaked activity leases after test: ${JSON.stringify(leftover)}`);
        }
    });

    test('cleanGenerationPreviewText strips think/thinking/reasoning blocks (including unclosed tails), style/script blocks, HTML tags, and Markdown', () => {
        expect(cleanGenerationPreviewText(
            '<think>private chain of thought</think>'
            + '<thinking>\nmore secret reasoning\n</thinking>'
            + '<reasoning data-foo="1">internal note</reasoning>'
            + '<style>.secret { color: red; }</style>'
            + '<script>window.x = 1;</script>'
            + '<p>Hello <b>world</b>! *italic* `code`</p>'
            + ' # Heading > quote ~~gone~~',
        )).toBe('Hello world ! italic code Heading quote gone');

        expect(cleanGenerationPreviewText(
            '<p>First paragraph</p><p>Second paragraph</p>',
        )).toBe('First paragraph Second paragraph');

        expect(cleanGenerationPreviewText(
            'Visible prefix <think>streaming unfinished thought without closing tag',
        )).toBe('Visible prefix');

        expect(cleanGenerationPreviewText(
            'Start <thinking>unclosed thinking</thinking> middle <reasoning>unclosed reasoning tail',
        )).toBe('Start middle');
    });

    test('normal streaming generation drives generating -> 800ms throttled updates -> done clearing startedAt so subsequent IMPERSONATE_READY does not reuse stale timestamp', () => {
        jest.useFakeTimers();
        let currentNow = 10_000;
        const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => currentNow);
        cleanupHooks.push(() => nowSpy.mockRestore());

        installIOSBridge();
        expect(hasIOSGenerationStatusBridge()).toBe(true);

        controller = createController();
        controller.syncMobileKeepAliveUi();

        const releaseGen = registry.acquireActivityLease({ source: 'core:generation', scope: 'chat' });
        eventSource.emit(EVENT_TYPES.GENERATION_AFTER_COMMANDS, 'normal', {}, false);

        expect(setGenerationActive).toHaveBeenCalledWith(true);
        expect(updateGenerationStatus).toHaveBeenLastCalledWith({
            status: 'generating',
            characterName: 'Seraphina',
            charCount: 0,
            previewText: '',
            startedAt: 10_000,
        });

        updateGenerationStatus.mockClear();

        // Within 800ms window: throttled
        currentNow = 10_100;
        eventSource.emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, '<think>secret</think>Hel');
        expect(updateGenerationStatus).not.toHaveBeenCalled();

        // Still within 800ms window: updates payload for scheduled flush
        currentNow = 10_400;
        eventSource.emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, '<think>secret</think>Hello **there**');
        expect(updateGenerationStatus).not.toHaveBeenCalled();

        // Flush at 800ms boundary
        currentNow = 10_800;
        jest.advanceTimersByTime(700);
        expect(updateGenerationStatus).toHaveBeenCalledTimes(1);
        expect(updateGenerationStatus).toHaveBeenLastCalledWith({
            status: 'generating',
            characterName: 'Seraphina',
            charCount: 11,
            previewText: 'Hello there',
            startedAt: 10_000,
        });

        updateGenerationStatus.mockClear();
        currentNow = 12_500;
        chat[0] = { is_user: false, name: 'Seraphina', mes: 'Hello **there**, traveler!' };
        eventSource.emit(EVENT_TYPES.MESSAGE_RECEIVED, 0);
        releaseGen();

        expect(updateGenerationStatus).toHaveBeenCalledTimes(1);
        expect(updateGenerationStatus).toHaveBeenLastCalledWith({
            status: 'done',
            characterName: 'Seraphina',
            charCount: 22,
            previewText: 'Hello there, traveler!',
            startedAt: 10_000,
        });

        // Subsequent IMPERSONATE_READY without a new GENERATION_AFTER_COMMANDS must not reuse 10_000
        updateGenerationStatus.mockClear();
        currentNow = 25_000;
        eventSource.emit(EVENT_TYPES.IMPERSONATE_READY, 'User impersonated line');

        expect(updateGenerationStatus).toHaveBeenCalledTimes(1);
        expect(updateGenerationStatus).toHaveBeenLastCalledWith({
            status: 'done',
            characterName: 'Seraphina',
            charCount: 22,
            previewText: 'User impersonated line',
            startedAt: 0,
        });

        jest.advanceTimersByTime(10_000);
    });

    test('disabling iOS keep-alive mid-generation via setKeepAliveMode("off") emits idle status and setGenerationActive(false) simultaneously', async () => {
        jest.useFakeTimers();
        installIOSBridge();
        controller = createController();
        controller.syncMobileKeepAliveUi();

        const releaseGen = registry.acquireActivityLease({ source: 'core:generation', scope: 'chat' });
        eventSource.emit(EVENT_TYPES.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
        expect(getActiveKeepAliveMode()).toBe('ios');
        expect(setGenerationActive).toHaveBeenCalledWith(true);

        setGenerationActive.mockClear();
        updateGenerationStatus.mockClear();
        powerUser.luker_mobile_keep_alive_ios_enabled = false;
        const resultMode = await setKeepAliveMode('off');

        expect(resultMode).toBe('off');
        expect(updateGenerationStatus).toHaveBeenCalledWith({
            status: 'idle',
            characterName: '',
            charCount: 0,
            previewText: '',
            startedAt: 0,
        });
        expect(setGenerationActive).toHaveBeenCalledWith(false);

        // Subsequent stream tokens or lease release must not re-activate native state
        updateGenerationStatus.mockClear();
        setGenerationActive.mockClear();
        eventSource.emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, 'late token');
        releaseGen();
        jest.advanceTimersByTime(10_000);
        expect(updateGenerationStatus).not.toHaveBeenCalled();
        expect(setGenerationActive).not.toHaveBeenCalled();
    });

    test('releasing core:generation lease without MESSAGE_RECEIVED or GENERATION_STOPPED emits status failed instead of done', () => {
        jest.useFakeTimers();
        let currentNow = 5_000;
        const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => currentNow);
        cleanupHooks.push(() => nowSpy.mockRestore());

        installIOSBridge();
        controller = createController();
        controller.syncMobileKeepAliveUi();

        const releaseGen = registry.acquireActivityLease({ source: 'core:generation', scope: 'chat' });
        eventSource.emit(EVENT_TYPES.GENERATION_AFTER_COMMANDS, 'normal', {}, false);

        updateGenerationStatus.mockClear();
        currentNow = 7_200;
        releaseGen();

        expect(updateGenerationStatus).toHaveBeenCalledTimes(1);
        expect(updateGenerationStatus).toHaveBeenLastCalledWith({
            status: 'failed',
            characterName: 'Seraphina',
            charCount: 0,
            previewText: '',
            startedAt: 5_000,
        });
        expect(updateGenerationStatus).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }));

        jest.advanceTimersByTime(10_000);
    });

    test('GENERATION_STOPPED clears startedAt and CHAT_CHANGED resets Live Activity to idle', () => {
        jest.useFakeTimers();
        let currentNow = 20_000;
        const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => currentNow);
        cleanupHooks.push(() => nowSpy.mockRestore());

        installIOSBridge();
        controller = createController();
        controller.syncMobileKeepAliveUi();

        const releaseGen = registry.acquireActivityLease({ source: 'core:generation', scope: 'chat' });
        eventSource.emit(EVENT_TYPES.GENERATION_AFTER_COMMANDS, 'normal', {}, false);

        currentNow = 22_000;
        eventSource.emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, 'Partial reply');
        updateGenerationStatus.mockClear();

        currentNow = 23_000;
        eventSource.emit(EVENT_TYPES.GENERATION_STOPPED);
        releaseGen();

        expect(updateGenerationStatus).toHaveBeenCalledTimes(1);
        expect(updateGenerationStatus).toHaveBeenLastCalledWith({
            status: 'stopped',
            characterName: 'Seraphina',
            charCount: 13,
            previewText: 'Partial reply',
            startedAt: 20_000,
        });

        // Subsequent IMPERSONATE_READY after stop must start from 0 timestamp
        updateGenerationStatus.mockClear();
        eventSource.emit(EVENT_TYPES.IMPERSONATE_READY, 'Fresh line');
        expect(updateGenerationStatus).toHaveBeenLastCalledWith({
            status: 'done',
            characterName: 'Seraphina',
            charCount: 10,
            previewText: 'Fresh line',
            startedAt: 0,
        });

        updateGenerationStatus.mockClear();
        eventSource.emit(EVENT_TYPES.CHAT_CHANGED);
        expect(updateGenerationStatus).toHaveBeenLastCalledWith({
            status: 'idle',
            characterName: 'Seraphina',
            charCount: 0,
            previewText: '',
            startedAt: 0,
        });

        jest.advanceTimersByTime(10_000);
    });

    test('clock rollback does not freeze throttled streaming updates', () => {
        jest.useFakeTimers();
        let currentNow = 50_000;
        const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => currentNow);
        cleanupHooks.push(() => nowSpy.mockRestore());

        installIOSBridge();
        controller = createController();
        controller.syncMobileKeepAliveUi();

        const releaseGen = registry.acquireActivityLease({ source: 'core:generation', scope: 'chat' });
        try {
            eventSource.emit(EVENT_TYPES.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
            updateGenerationStatus.mockClear();

            // Clock jumps backwards before the throttle interval has elapsed
            currentNow = 10_000;
            eventSource.emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, 'Recovered token');

            expect(updateGenerationStatus).toHaveBeenCalledTimes(1);
            expect(updateGenerationStatus).toHaveBeenLastCalledWith({
                status: 'generating',
                characterName: 'Seraphina',
                charCount: 15,
                previewText: 'Recovered token',
                startedAt: 50_000,
            });
        } finally {
            releaseGen();
        }
        jest.advanceTimersByTime(10_000);
    });

    test('web mode updates navigator.audioSession.type for PiP/audio and restores original value on exit; native iOS mode never touches navigator.audioSession', async () => {
        // Part 1: Web mode PiP & Audio
        let sessionType = 'play-and-record';
        const sessionAccesses = { gets: 0, sets: [] };
        const audioSessionMock = {
            get type() {
                sessionAccesses.gets += 1;
                return sessionType;
            },
            set type(val) {
                sessionAccesses.sets.push(val);
                sessionType = val;
            },
        };

        const origDocPip = Object.getOwnPropertyDescriptor(document, 'pictureInPictureEnabled');
        const origDocPipEl = Object.getOwnPropertyDescriptor(document, 'pictureInPictureElement');
        const origExitPip = document.exitPictureInPicture;
        const origReqPip = HTMLVideoElement.prototype.requestPictureInPicture;
        const origMediaPlay = HTMLMediaElement.prototype.play;
        const origMediaPause = HTMLMediaElement.prototype.pause;
        const origMediaLoad = HTMLMediaElement.prototype.load;
        const origAudioCtx = window.AudioContext;
        const origMediaSession = Object.getOwnPropertyDescriptor(navigator, 'mediaSession');
        const origAudioSession = Object.getOwnPropertyDescriptor(navigator, 'audioSession');
        const origMediaMetadata = globalThis.MediaMetadata;

        let activePipElement = null;
        Object.defineProperty(document, 'pictureInPictureEnabled', { configurable: true, value: true });
        Object.defineProperty(document, 'pictureInPictureElement', {
            configurable: true,
            get: () => activePipElement,
        });
        document.exitPictureInPicture = jest.fn(async () => {
            activePipElement = null;
        });
        HTMLVideoElement.prototype.requestPictureInPicture = jest.fn(async function requestPip() {
            activePipElement = this;
            return {};
        });
        HTMLMediaElement.prototype.play = jest.fn(async () => {});
        HTMLMediaElement.prototype.pause = jest.fn(() => {});
        HTMLMediaElement.prototype.load = jest.fn(() => {});

        class FakeAudioContext {
            constructor() {
                this.state = 'running';
                this.destination = {};
            }
            createGain() {
                return { gain: { value: 0 }, connect: () => ({ connect: () => {} }), disconnect: () => {} };
            }
            createOscillator() {
                return { frequency: { value: 0 }, connect: () => ({ connect: () => {} }), start: () => {}, stop: () => {}, disconnect: () => {} };
            }
            async resume() { this.state = 'running'; }
            async suspend() { this.state = 'suspended'; }
            async close() { this.state = 'closed'; }
        }
        window.AudioContext = FakeAudioContext;
        globalThis.MediaMetadata = function FakeMediaMetadata(data) {
            return data;
        };
        Object.defineProperty(navigator, 'mediaSession', {
            configurable: true,
            value: { metadata: null, setActionHandler: () => {}, playbackState: 'none' },
        });
        Object.defineProperty(navigator, 'audioSession', {
            configurable: true,
            value: audioSessionMock,
        });

        cleanupHooks.push(() => {
            if (origDocPip) Object.defineProperty(document, 'pictureInPictureEnabled', origDocPip);
            else delete document.pictureInPictureEnabled;
            if (origDocPipEl) Object.defineProperty(document, 'pictureInPictureElement', origDocPipEl);
            else delete document.pictureInPictureElement;
            document.exitPictureInPicture = origExitPip;
            HTMLVideoElement.prototype.requestPictureInPicture = origReqPip;
            HTMLMediaElement.prototype.play = origMediaPlay;
            HTMLMediaElement.prototype.pause = origMediaPause;
            HTMLMediaElement.prototype.load = origMediaLoad;
            window.AudioContext = origAudioCtx;
            globalThis.MediaMetadata = origMediaMetadata;
            if (origMediaSession) Object.defineProperty(navigator, 'mediaSession', origMediaSession);
            else delete navigator.mediaSession;
            if (origAudioSession) Object.defineProperty(navigator, 'audioSession', origAudioSession);
            else delete navigator.audioSession;
        });

        expect(initKeepAlive()).toBe('web');

        // Enter PiP -> sets 'ambient', exit ('off') -> restores 'play-and-record'
        await setKeepAliveMode('pip');
        expect(sessionType).toBe('ambient');
        await setKeepAliveMode('off');
        expect(sessionType).toBe('play-and-record');

        // Enter Audio -> sets 'playback', exit ('off') -> restores 'play-and-record'
        await setKeepAliveMode('audio');
        expect(sessionType).toBe('playback');
        await setKeepAliveMode('off');
        expect(sessionType).toBe('play-and-record');

        // Part 2: Native iOS mode must never read or write navigator.audioSession.type
        const nativeAudioSessionSpy = {
            get: jest.fn(() => 'auto'),
            set: jest.fn(),
        };
        const navigatorAudioSessionSpy = jest.fn(() => {
            const obj = {};
            Object.defineProperty(obj, 'type', {
                get: nativeAudioSessionSpy.get,
                set: nativeAudioSessionSpy.set,
            });
            return obj;
        });
        Object.defineProperty(navigator, 'audioSession', {
            configurable: true,
            get: navigatorAudioSessionSpy,
        });

        installIOSBridge();
        expect(getKeepAlivePlatform()).toBe('ios');
        await setKeepAliveMode('ios');
        await setKeepAliveMode('off');

        expect(navigatorAudioSessionSpy).not.toHaveBeenCalled();
        expect(nativeAudioSessionSpy.get).not.toHaveBeenCalled();
        expect(nativeAudioSessionSpy.set).not.toHaveBeenCalled();
    });
});
