import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { EventEmitter } from '../public/lib/eventemitter.js';
import { createActivityGuardRegistry } from '../public/scripts/activity-guard.js';
import {
    cleanGenerationPreviewText,
    createMobileKeepAliveController,
} from '../public/scripts/lib/mobile-keep-alive-controller.js';

const EVENT_TYPES = {
    CHAT_CHANGED: 'chat_id_changed',
    GENERATION_STARTED: 'generation_started',
    GENERATION_AFTER_COMMANDS: 'generation_after_commands',
    STREAM_TOKEN_RECEIVED: 'stream_token_received',
    MESSAGE_RECEIVED: 'message_received',
    IMPERSONATE_READY: 'impersonate_ready',
    GENERATION_STOPPED: 'generation_stopped',
};

describe('iOS Live Activity and keep-alive state machine', () => {
    let registry;
    let eventSource;
    let powerUser;
    let characters;
    let chat;
    let pipViewStatus;
    let activeKeepAliveMode;
    let setKeepAliveMode;
    let updateGenerationStatus;
    let currentNow;
    let controller;

    function createController(overrides = {}) {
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
            getActiveKeepAliveMode: () => activeKeepAliveMode,
            getKeepAlivePlatform: () => 'ios',
            hasNativeKeepAliveBridge: () => true,
            initKeepAlive: () => 'ios',
            isKeepAliveSupported: () => true,
            isPipWindowOpen: () => false,
            onKeepAliveStateChanged: () => {},
            setKeepAliveMode,
            setPipPrimingEnabled: () => {},
            getPipViewStatus: () => pipViewStatus,
            updatePipView: ({ status }) => {
                if (status) pipViewStatus = status;
            },
            updateIOSGenerationStatus: updateGenerationStatus,
            hasActiveSource: registry.hasActiveSource,
            hasKeepAliveHold: registry.hasKeepAliveHold,
            subscribeActivityGuard: registry.subscribeActivityGuard,
            syncMobileKeepAliveCheckbox: () => {},
            t: (s, ...v) => (Array.isArray(s) ? String.raw(s, ...v) : String(s)),
            now: () => currentNow,
            getJQuery: () => () => ({ closest: () => ({ hide: () => {}, toggle: () => {} }) }),
            getDocument: () => null,
            getToastr: () => ({ warning: jest.fn(), error: jest.fn() }),
            ...overrides,
        });
    }

    beforeEach(() => {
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
        activeKeepAliveMode = 'off';
        setKeepAliveMode = jest.fn(async (mode) => {
            activeKeepAliveMode = mode;
            return mode;
        });
        updateGenerationStatus = jest.fn(() => true);
        currentNow = 10_000;
        controller = null;
    });

    afterEach(() => {
        controller?.cancelScopedKeepAliveDeactivateTimer?.();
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
        currentNow = 10_000;

        controller = createController();
        controller.syncMobileKeepAliveUi();

        const releaseGen = registry.acquireActivityLease({ source: 'core:generation', scope: 'chat' });
        eventSource.emit(EVENT_TYPES.GENERATION_AFTER_COMMANDS, 'normal', {}, false);

        expect(setKeepAliveMode).toHaveBeenCalledWith('ios');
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

    test('releasing core:generation lease without MESSAGE_RECEIVED or GENERATION_STOPPED emits status failed instead of done', () => {
        jest.useFakeTimers();
        currentNow = 5_000;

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
        currentNow = 20_000;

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
        currentNow = 50_000;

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
});
