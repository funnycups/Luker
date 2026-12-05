/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { EventEmitter } from '../public/lib/eventemitter.js';
import { createActivityGuardRegistry } from '../public/scripts/activity-guard.js';
import {
    cleanGenerationPreviewText,
    createMobileKeepAliveController,
} from '../public/scripts/lib/mobile-keep-alive-controller.js';
import {
    hasIOSGenerationStatusBridge,
    initKeepAlive,
    setKeepAliveMode,
    updateIOSGenerationStatus,
} from '../public/scripts/luker-keep-alive.js';
import { createWindow } from '../public/scripts/workbench/ui/window.js';
import { createDock, createRecorder, createRunStore } from '../public/scripts/run-panel/index.js';
import { accountLocalStorage } from '../public/scripts/lens-shared/current-account.js';

const EVENT_TYPES = {
    CHAT_CHANGED: 'chat_id_changed',
    GENERATION_STARTED: 'generation_started',
    GENERATION_AFTER_COMMANDS: 'generation_after_commands',
    STREAM_TOKEN_RECEIVED: 'stream_token_received',
    MESSAGE_RECEIVED: 'message_received',
    IMPERSONATE_READY: 'impersonate_ready',
    GENERATION_STOPPED: 'generation_stopped',
};

function makeChain(overrides = {}) {
    const chain = { length: 0, is: () => false, hasClass: () => false };
    for (const method of ['on', 'off', 'one', 'val', 'text', 'html', 'attr', 'prop', 'css', 'addClass', 'removeClass', 'toggleClass', 'show', 'hide', 'toggle', 'append', 'prepend', 'empty', 'remove', 'find', 'closest', 'children', 'parent', 'filter', 'first', 'last', 'eq', 'each', 'trigger', 'focus', 'blur', 'click', 'data']) {
        chain[method] = () => chain;
    }
    return Object.assign(chain, overrides);
}

beforeAll(() => {
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    if (!globalThis.cancelAnimationFrame) {
        globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    }
    if (!globalThis.CSS) globalThis.CSS = {};
    if (typeof globalThis.CSS.escape !== 'function') {
        globalThis.CSS.escape = (s) => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, (c) => `\\${c}`);
    }
});

describe('iOS generation status bridge & throttled Live Activity sync', () => {
    let registry;
    let eventSource;
    let powerUser;
    let characters;
    let chat;
    let currentChid;
    let clockMs;
    let mockLukerIOS;
    let controller;

    beforeEach(() => {
        jest.useFakeTimers();
        clockMs = 1_760_000_000_000;
        registry = createActivityGuardRegistry();
        eventSource = new EventEmitter();
        powerUser = {
            luker_mobile_keep_alive_web_audio_enabled: false,
            luker_mobile_keep_alive_web_pip_enabled: false,
            luker_mobile_keep_alive_android_enabled: false,
            luker_mobile_keep_alive_harmony_enabled: false,
            luker_mobile_keep_alive_ios_enabled: true,
        };
        characters = [{ name: 'Seraphina', avatar: 'sera.png' }];
        currentChid = 0;
        chat = [];
        mockLukerIOS = {
            setGenerationActive: jest.fn(),
            updateGenerationStatus: jest.fn(),
        };
        window.LukerIOS = mockLukerIOS;

        const jq = () => makeChain();
        controller = createMobileKeepAliveController({
            getPowerUser: () => powerUser,
            getCharacters: () => characters,
            getChat: () => chat,
            getThisChid: () => currentChid,
            getName2: () => 'FallbackName',
            getThumbnailUrl: () => '',
            eventSource,
            getEventTypes: () => EVENT_TYPES,
            saveSettingsDebounced: () => {},
            isMobile: () => true,
            shouldSendOnEnter: () => false,
            getActiveKeepAliveMode: () => 'ios',
            getKeepAlivePlatform: () => 'ios',
            hasNativeKeepAliveBridge: () => true,
            initKeepAlive: () => 'ios',
            isKeepAliveSupported: () => true,
            isPipWindowOpen: () => false,
            onKeepAliveStateChanged: () => {},
            setKeepAliveMode: async () => 'ios',
            setPipPrimingEnabled: () => {},
            getPipViewStatus: () => 'idle',
            updatePipView: () => {},
            hasActiveSource: registry.hasActiveSource,
            hasKeepAliveHold: registry.hasKeepAliveHold,
            subscribeActivityGuard: registry.subscribeActivityGuard,
            syncMobileKeepAliveCheckbox: () => {},
            updateIOSGenerationStatus: (payload) => updateIOSGenerationStatus(payload),
            now: () => clockMs,
            t: (s, ...v) => (Array.isArray(s) ? String.raw(s, ...v) : String(s)),
            getJQuery: () => jq,
            getDocument: () => ({ addEventListener: () => {}, visibilityState: 'visible' }),
            getToastr: () => ({ warning: jest.fn(), error: jest.fn() }),
        });
    });

    afterEach(() => {
        controller.cancelScopedKeepAliveDeactivateTimer();
        delete window.LukerIOS;
        jest.useRealTimers();
    });

    test('cleanGenerationPreviewText strips complete and trailing partial HTML tags plus Markdown noise', () => {
        expect(cleanGenerationPreviewText('<p>**Hello** <em>world</em>!</p>  <span class="unfinished')).toBe('Hello world !');
        expect(cleanGenerationPreviewText('### Title\n> `code` ~strike~')).toBe('Title code strike');
    });

    test('throttles STREAM_TOKEN_RECEIVED at 800ms and pushes immediate start, done, stopped, and chat-switch idle updates', () => {
        expect(hasIOSGenerationStatusBridge()).toBe(true);
        controller.syncMobileKeepAliveUi();

        // 1. Generation start pushes immediately at t = 1_760_000_000_000
        eventSource.emit(EVENT_TYPES.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
        expect(mockLukerIOS.updateGenerationStatus).toHaveBeenCalledTimes(1);
        expect(mockLukerIOS.updateGenerationStatus).toHaveBeenLastCalledWith({
            status: 'generating',
            characterName: 'Seraphina',
            charCount: 0,
            previewText: '',
            startedAt: 1_760_000_000_000,
        });

        // 2. Rapid streaming burst within 800ms coalesces into a single trailing IPC call
        clockMs += 150;
        eventSource.emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, '<b>First</b>');
        clockMs += 200;
        eventSource.emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, '<b>First</b> *second*');
        clockMs += 250;
        eventSource.emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, '<b>First</b> *second* third <div style="color:red');
        expect(mockLukerIOS.updateGenerationStatus).toHaveBeenCalledTimes(1);

        // Advance to reach the 800ms window from start (remaining 200ms)
        clockMs += 200;
        jest.advanceTimersByTime(650);
        expect(mockLukerIOS.updateGenerationStatus).toHaveBeenCalledTimes(2);
        expect(mockLukerIOS.updateGenerationStatus).toHaveBeenLastCalledWith({
            status: 'generating',
            characterName: 'Seraphina',
            charCount: 'First second third'.length,
            previewText: 'First second third',
            startedAt: 1_760_000_000_000,
        });

        // 3. Another token 300ms later queues a new trailing timer, but MESSAGE_RECEIVED cancels it immediately
        clockMs += 300;
        const longPrefix = 'A'.repeat(200);
        eventSource.emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, `${longPrefix} mid-stream`);
        expect(mockLukerIOS.updateGenerationStatus).toHaveBeenCalledTimes(2);

        clockMs += 100;
        chat[0] = { is_user: false, name: 'Seraphina', mes: `${longPrefix} final clean tail.` };
        eventSource.emit(EVENT_TYPES.MESSAGE_RECEIVED, 0);
        expect(mockLukerIOS.updateGenerationStatus).toHaveBeenCalledTimes(3);
        const donePayload = mockLukerIOS.updateGenerationStatus.mock.calls[2][0];
        expect(donePayload.status).toBe('done');
        expect(donePayload.characterName).toBe('Seraphina');
        expect(donePayload.charCount).toBe(200 + ' final clean tail.'.length);
        expect(donePayload.previewText.length).toBeLessThanOrEqual(160);
        expect(donePayload.previewText.endsWith('final clean tail.')).toBe(true);
        expect(donePayload.startedAt).toBe(1_760_000_000_000);

        // Advancing timers past 800ms must NOT emit a stale 'generating' payload after 'done'
        clockMs += 1000;
        jest.advanceTimersByTime(1000);
        expect(mockLukerIOS.updateGenerationStatus).toHaveBeenCalledTimes(3);

        // 4. Stopping an active generation cancels pending stream timer and emits 'stopped'
        clockMs += 500;
        const stopStartedAt = clockMs;
        eventSource.emit(EVENT_TYPES.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
        clockMs += 100;
        eventSource.emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, 'Partial reply');
        eventSource.emit(EVENT_TYPES.GENERATION_STOPPED);
        expect(mockLukerIOS.updateGenerationStatus).toHaveBeenLastCalledWith({
            status: 'stopped',
            characterName: 'Seraphina',
            charCount: 'Partial reply'.length,
            previewText: 'Partial reply',
            startedAt: stopStartedAt,
        });
        const countAfterStop = mockLukerIOS.updateGenerationStatus.mock.calls.length;
        jest.advanceTimersByTime(1000);
        expect(mockLukerIOS.updateGenerationStatus).toHaveBeenCalledTimes(countAfterStop);

        // 5. Switching chats resets to 'idle'
        characters[1] = { name: 'Lyra', avatar: 'lyra.png' };
        currentChid = 1;
        eventSource.emit(EVENT_TYPES.CHAT_CHANGED);
        expect(mockLukerIOS.updateGenerationStatus).toHaveBeenLastCalledWith({
            status: 'idle',
            characterName: 'Lyra',
            charCount: 0,
            previewText: '',
            startedAt: 0,
        });
    });

    test('skips updateGenerationStatus when iOS keep-alive is disabled or bridge lacks updateGenerationStatus', () => {
        powerUser.luker_mobile_keep_alive_ios_enabled = false;
        controller.syncMobileKeepAliveUi();

        eventSource.emit(EVENT_TYPES.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
        eventSource.emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, 'Ignored');
        jest.advanceTimersByTime(1000);
        expect(mockLukerIOS.updateGenerationStatus).not.toHaveBeenCalled();

        // Legacy native shell with setGenerationActive only (no updateGenerationStatus)
        powerUser.luker_mobile_keep_alive_ios_enabled = true;
        window.LukerIOS = { setGenerationActive: jest.fn() };
        expect(hasIOSGenerationStatusBridge()).toBe(false);
        expect(() => {
            eventSource.emit(EVENT_TYPES.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
            eventSource.emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, 'Safe fallback');
            jest.advanceTimersByTime(1000);
        }).not.toThrow();
    });
});

describe('Web PiP & Audio navigator.audioSession management', () => {
    const origPicEnabled = Object.getOwnPropertyDescriptor(document, 'pictureInPictureEnabled');
    const origReqPip = HTMLVideoElement.prototype.requestPictureInPicture;
    const origExitPip = document.exitPictureInPicture;
    const origVidPlay = HTMLMediaElement.prototype.play;
    const origVidPause = HTMLMediaElement.prototype.pause;
    const origVidLoad = HTMLMediaElement.prototype.load;
    const origAudio = globalThis.Audio;
    const origAudioCtx = window.AudioContext;
    const origAudioSession = Object.getOwnPropertyDescriptor(navigator, 'audioSession');

    afterEach(async () => {
        try {
            await setKeepAliveMode('off');
        } catch (_) {
            /* noop */
        }
        if (origPicEnabled) Object.defineProperty(document, 'pictureInPictureEnabled', origPicEnabled);
        else delete document.pictureInPictureEnabled;
        if (origReqPip) HTMLVideoElement.prototype.requestPictureInPicture = origReqPip;
        else delete HTMLVideoElement.prototype.requestPictureInPicture;
        if (origExitPip) document.exitPictureInPicture = origExitPip;
        else delete document.exitPictureInPicture;
        HTMLMediaElement.prototype.play = origVidPlay;
        HTMLMediaElement.prototype.pause = origVidPause;
        HTMLMediaElement.prototype.load = origVidLoad;
        globalThis.Audio = origAudio;
        window.AudioContext = origAudioCtx;
        if (origAudioSession) Object.defineProperty(navigator, 'audioSession', origAudioSession);
        else delete navigator.audioSession;
        delete document.pictureInPictureElement;
    });

    test('sets navigator.audioSession.type to ambient on PiP entry, restores playback on Audio entry, and tolerates throwing setters', async () => {
        const sessionTypes = [];
        let currentType = 'auto';
        let throwOnSet = false;
        Object.defineProperty(navigator, 'audioSession', {
            configurable: true,
            value: {
                get type() { return currentType; },
                set type(next) {
                    if (throwOnSet) throw new DOMException('NotAllowedError');
                    currentType = next;
                    sessionTypes.push(next);
                },
            },
        });

        Object.defineProperty(document, 'pictureInPictureEnabled', { configurable: true, value: true });
        HTMLMediaElement.prototype.load = jest.fn();
        HTMLMediaElement.prototype.pause = jest.fn();
        HTMLMediaElement.prototype.play = jest.fn(async () => {});
        HTMLVideoElement.prototype.requestPictureInPicture = jest.fn(async function () {
            document.pictureInPictureElement = this;
            return {};
        });
        document.exitPictureInPicture = jest.fn(async () => {
            document.pictureInPictureElement = null;
        });

        window.AudioContext = class MockAudioContext {
            constructor() {
                this.state = 'running';
                this.destination = {};
            }
            createGain() {
                return { gain: { value: 1 }, connect: () => ({ connect: () => {} }), disconnect: () => {} };
            }
            createOscillator() {
                return { frequency: { value: 1 }, connect: () => ({ connect: () => {} }), start: () => {}, stop: () => {}, disconnect: () => {} };
            }
            async resume() {}
            async close() {}
        };
        globalThis.Audio = class MockAudio {
            constructor() {
                this.loop = false;
                this.volume = 1;
                this.preload = 'auto';
                this.paused = false;
            }
            addEventListener() {}
            removeEventListener() {}
            async play() {}
            pause() {}
        };

        expect(initKeepAlive()).toBe('web');

        await expect(setKeepAliveMode('pip')).resolves.toBe('pip');
        expect(currentType).toBe('ambient');

        await expect(setKeepAliveMode('audio')).resolves.toBe('audio');
        expect(currentType).toBe('playback');
        expect(sessionTypes).toEqual(['ambient', 'playback']);

        // Throwing audioSession setter must never break PiP entry
        throwOnSet = true;
        await expect(setKeepAliveMode('pip')).resolves.toBe('pip');
    });
});

describe('iPhone Duo foldable viewport transitions across 640px (Workbench & Run Dock)', () => {
    const origMatchMedia = globalThis.matchMedia;
    const origW = globalThis.innerWidth;
    const origH = globalThis.innerHeight;

    let mqlListeners;

    function installDynamicMatchMedia() {
        mqlListeners = new Set();
        globalThis.matchMedia = (query) => {
            if (query !== '(max-width: 640px)') {
                return { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
            }
            return {
                get matches() {
                    return globalThis.innerWidth <= 640;
                },
                addEventListener: (ev, fn) => {
                    if (ev === 'change') mqlListeners.add(fn);
                },
                removeEventListener: (ev, fn) => {
                    if (ev === 'change') mqlListeners.delete(fn);
                },
            };
        };
    }

    function setFoldableViewport(width, height, { fireResize = true, fireMql = true } = {}) {
        Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
        Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true });
        if (fireResize) {
            window.dispatchEvent(new Event('resize'));
        }
        if (fireMql) {
            for (const fn of [...mqlListeners]) {
                fn({ matches: width <= 640 });
            }
        }
    }

    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        localStorage.clear();
        globalThis.Luker = {
            getContext: () => ({
                accountsEnabled: true,
                currentUser: { handle: 'duo_user' },
                settingsReady: true,
                translate: (s) => s,
                getCurrentLocale: () => 'en',
            }),
        };
        installDynamicMatchMedia();
    });

    afterEach(() => {
        globalThis.matchMedia = origMatchMedia;
        Object.defineProperty(window, 'innerWidth', { value: origW, configurable: true, writable: true });
        Object.defineProperty(window, 'innerHeight', { value: origH, configurable: true, writable: true });
    });

    test('Workbench window and pill stay strictly on-screen and toggle .is-compact when folding 820x1080 -> 390x844 and unfolding', () => {
        // Start unfolded on iPhone Duo inner screen (820x1080) with window & pill placed near far edges
        localStorage.setItem('workbench.prefs.v1', JSON.stringify({
            box: { left: 240, top: 360, width: 560, height: 620 },
            mobileBox: { left: 140, top: 680, width: 366, height: 500 },
            pill: { right: 590, bottom: 980 },
            mobilePill: { right: 340, bottom: 920 },
        }));
        setFoldableViewport(820, 1080, { fireResize: false, fireMql: false });

        const wb = createWindow({
            title: 'Workbench',
            theme: () => 'dark',
            onThemeToggle: () => {},
            startCollapsed: false,
        });
        document.body.appendChild(wb.layer);
        wb.refresh();

        try {
            expect(wb.isCompact()).toBe(false);
            expect(wb.layer.classList.contains('is-compact')).toBe(false);
            expect(parseInt(wb.win.style.left, 10)).toBe(240);
            expect(parseInt(wb.win.style.width, 10)).toBe(560);

            // Fold iPhone Duo to 390x844 cover display -> immediately switches to compact & clamps inside 390x844
            setFoldableViewport(390, 844);
            expect(wb.isCompact()).toBe(true);
            expect(wb.layer.classList.contains('is-compact')).toBe(true);
            const compactLeft = parseInt(wb.win.style.left, 10);
            const compactTop = parseInt(wb.win.style.top, 10);
            const compactW = parseInt(wb.win.style.width, 10);
            const compactH = parseInt(wb.win.style.height, 10);
            expect(compactLeft).toBeGreaterThanOrEqual(0);
            expect(compactTop).toBeGreaterThanOrEqual(0);
            expect(compactLeft + compactW).toBeLessThanOrEqual(390);
            expect(compactTop + compactH).toBeLessThanOrEqual(844);

            // Collapse to pill on 390x844 cover display -> mobilePill (340, 920) is clamped inside 390x844
            wb.collapse();
            const coverPillRight = parseInt(wb.pill.style.right, 10);
            const coverPillBottom = parseInt(wb.pill.style.bottom, 10);
            expect(coverPillRight).toBeGreaterThanOrEqual(4);
            expect(coverPillRight + 200).toBeLessThanOrEqual(390 - 4);
            expect(coverPillBottom).toBeGreaterThanOrEqual(4);
            expect(coverPillBottom + 42).toBeLessThanOrEqual(844 - 4);

            // Unfold into Split View / landscape inner width (680x760) via matchMedia change -> desktop pill & box clamp inside 680x760
            setFoldableViewport(680, 760, { fireResize: false, fireMql: true });
            expect(wb.isCompact()).toBe(false);
            expect(wb.layer.classList.contains('is-compact')).toBe(false);
            const splitPillRight = parseInt(wb.pill.style.right, 10);
            const splitPillBottom = parseInt(wb.pill.style.bottom, 10);
            expect(splitPillRight + 200).toBeLessThanOrEqual(680 - 4);
            expect(splitPillBottom + 42).toBeLessThanOrEqual(760 - 4);

            wb.expand();
            const splitLeft = parseInt(wb.win.style.left, 10);
            const splitTop = parseInt(wb.win.style.top, 10);
            expect(splitLeft).toBeLessThanOrEqual(680 - 120);
            expect(splitTop).toBeLessThanOrEqual(760 - 46);
        } finally {
            wb.destroy();
        }
    });

    test('Run Dock floating window and pill re-clamp and update .is-compact across 820x1080 <-> 390x844 fold/unfold', () => {
        localStorage.setItem('orchestraLens.dock.v1::duo_user', JSON.stringify({
            autoOpen: true,
            pos: { right: 500, bottom: 900 },
            mobilePos: { right: 260, bottom: 880 },
            pillPos: { right: 610, bottom: 1010 },
            mobilePillPos: { right: 320, bottom: 900 },
        }));
        setFoldableViewport(820, 1080, { fireResize: false, fireMql: false });

        const store = createRunStore();
        const recorder = createRecorder({ storage: accountLocalStorage() });
        recorder.attach(store, 'orchestrator');
        const dock = createDock({ recorder, container: document.body });
        const runId = store.startRun({ mode: 'spec' });

        try {
            const dockEl = document.body.querySelector('.rp-dock');
            const pillEl = document.body.querySelector('.rp-dock-pill');
            expect(dock.isOpen()).toBe(true);
            expect(dockEl.classList.contains('is-compact')).toBe(false);
            expect(parseInt(dockEl.style.right, 10)).toBe(500);

            // Fold to 390x844 firing ONLY window resize first (before matchMedia change):
            // dock must immediately enter compact mode and clamp inside 390x844!
            setFoldableViewport(390, 844, { fireResize: true, fireMql: false });
            expect(dockEl.classList.contains('is-compact')).toBe(true);
            const coverRight = parseInt(dockEl.style.right, 10);
            const coverBottom = parseInt(dockEl.style.bottom, 10);
            const coverWidth = parseInt(dockEl.style.width, 10);
            expect(coverRight).toBeGreaterThanOrEqual(8);
            expect(coverRight + coverWidth).toBeLessThanOrEqual(390 - 8);
            expect(coverBottom).toBeGreaterThanOrEqual(8);
            expect(coverBottom).toBeLessThanOrEqual(844 - 152);

            // Collapse to pill on 390x844 cover display -> clamped inside 390x844
            const collapseBtn = [...dockEl.querySelectorAll('.rp-dock-head button')].find((b) => b.title === 'Collapse');
            collapseBtn.click();
            expect(pillEl.hidden).toBe(false);
            expect(pillEl.classList.contains('is-compact')).toBe(true);
            const coverPillRight = parseInt(pillEl.style.right, 10);
            const coverPillTop = parseInt(pillEl.style.top, 10);
            expect(coverPillRight).toBeGreaterThanOrEqual(6);
            expect(coverPillRight + 180).toBeLessThanOrEqual(390 - 6);
            expect(coverPillTop).toBeGreaterThanOrEqual(6);
            expect(coverPillTop).toBeLessThanOrEqual(844 - 6);

            // Unfold to 680x760 -> pill & reopened dock drop .is-compact and clamp inside 680x760
            setFoldableViewport(680, 760);
            expect(pillEl.classList.contains('is-compact')).toBe(false);
            const unfoldedPillRight = parseInt(pillEl.style.right, 10);
            const unfoldedPillTop = parseInt(pillEl.style.top, 10);
            expect(unfoldedPillRight + 180).toBeLessThanOrEqual(680 - 6);
            expect(unfoldedPillTop).toBeGreaterThanOrEqual(6);

            dock.open();
            expect(dockEl.classList.contains('is-compact')).toBe(false);
            const unfoldedRight = parseInt(dockEl.style.right, 10);
            const unfoldedWidth = parseInt(dockEl.style.width, 10);
            expect(unfoldedRight + unfoldedWidth).toBeLessThanOrEqual(680 - 8);
        } finally {
            store.finishRun({ runId, status: 'committed', finalText: 'ok' });
            dock.destroy();
            recorder.detach();
        }
    });
});
