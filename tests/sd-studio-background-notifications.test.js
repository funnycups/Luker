/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { mountSdLens } from '../public/scripts/extensions/stable-diffusion/lens/app.js';
import { createStudioSession, createStudioSessionStore } from '../public/scripts/extensions/stable-diffusion/lens/studio-store.js';

function flushMicrotasks() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

function setPageVisibility(state, focused) {
    Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: state,
    });
    jest.spyOn(document, 'hasFocus').mockReturnValue(focused);
}

beforeAll(() => {
    globalThis.structuredClone ??= value => JSON.parse(JSON.stringify(value));
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = cb => setTimeout(cb, 0);
    }
    if (!globalThis.cancelAnimationFrame) {
        globalThis.cancelAnimationFrame = id => clearTimeout(id);
    }
});

beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    setPageVisibility('visible', true);
});

afterEach(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    jest.restoreAllMocks();
});

function createStudioTestHarness({
    generateTaskImpl,
    generateImageImpl = async () => '/user/images/_studio/out_1.png',
    studioPrompt = 'Studio instructions',
    presetEnabled = true,
} = {}) {
    const globalState = new Map();
    const ctx = {
        name1: 'User',
        name2: 'Lyra',
        extensionSettings: {
            sd: {
                source: 'google',
                model: 'gemini-2.5-flash-image',
                illustration: {
                    enabled: true,
                    autoGenerate: false,
                    initialized: true,
                    currentPresetId: presetEnabled ? 'preset_1' : '',
                    presets: presetEnabled ? [{
                        id: 'preset_1',
                        name: 'Default',
                        studioPrompt,
                        illustrationPrompt: 'Prompt',
                        explorationPrompt: 'Explore',
                        llm: { apiPresetName: '', llmPresetName: '' },
                        explorationLlm: { apiPresetName: '', llmPresetName: '' },
                        visualInspection: false,
                    }] : [],
                },
            },
        },
        getGlobalState: async (ns) => ({
            ok: true,
            state: globalState.has(ns) ? JSON.parse(JSON.stringify(globalState.get(ns))) : null,
        }),
        updateGlobalState: async (ns, fn) => {
            const cur = globalState.has(ns) ? JSON.parse(JSON.stringify(globalState.get(ns))) : {};
            const next = await fn(cur);
            globalState.set(ns, JSON.parse(JSON.stringify(next)));
            return { ok: true, state: JSON.parse(JSON.stringify(next)) };
        },
        generateTask: jest.fn(generateTaskImpl || (async () => ({
            assistantText: 'Painted the scene.',
            toolCalls: [{
                id: 'call_1',
                name: 'generate_image',
                args: { prompt: 'moonlit library' },
            }],
        }))),
        saveSettingsDebounced: jest.fn(),
        translate: (s) => s,
    };

    let hostOpen = true;
    const hostApp = {
        isOpen: () => hostOpen,
        toast: jest.fn(),
        open: jest.fn(),
        collapse: jest.fn(),
        refreshBadges: jest.fn(),
        notifyBackgroundResult: jest.fn(),
        dismissBackgroundNotification: jest.fn(),
    };

    const imageService = {
        getAvailableLoras: jest.fn(async () => ({ names: [], includeWeight: false })),
        getCapabilities: jest.fn(async () => ({
            supportsSourceImage: true,
            supportsCharacterReference: false,
            characterReferenceEnabled: false,
        })),
        generate: jest.fn(generateImageImpl),
    };

    return {
        ctx,
        hostApp,
        imageService,
        setHostOpen(v) { hostOpen = Boolean(v); },
    };
}

describe('Image Studio background notifications and session jump-back', () => {
    test('notifies Workbench when runTurn finishes while Workbench is collapsed and onOpen targets the session', async () => {
        let resolveTask;
        const { ctx, hostApp, imageService, setHostOpen } = createStudioTestHarness({
            generateTaskImpl: () => new Promise((resolve) => { resolveTask = resolve; }),
        });

        const host = document.createElement('div');
        document.body.appendChild(host);
        const lens = mountSdLens({ container: host, hostApp, getContext: () => ctx, imageService });
        await flushMicrotasks();

        try {
            const input = host.querySelector('[data-sd-role="studio-input"]');
            input.value = 'Draw a glowing lantern';
            input.dispatchEvent(new Event('input'));
            host.querySelector('[data-sd-role="studio-send"]').click();
            await flushMicrotasks();

            // Collapse Workbench while turn is in flight
            setHostOpen(false);
            resolveTask({
                assistantText: 'Done painting lantern.',
                toolCalls: [{ id: 'tc1', name: 'generate_image', args: { prompt: 'glowing lantern' } }],
            });
            await flushMicrotasks();
            await flushMicrotasks();

            expect(hostApp.notifyBackgroundResult).toHaveBeenCalledTimes(1);
            const payload = hostApp.notifyBackgroundResult.mock.calls[0][0];
            expect(payload.kind).toBe('studio');
            expect(payload.inView).toBe(false);
            expect(payload.error).toBe(false);
            expect(payload.statusText).toContain('1');
            expect(typeof payload.onOpen).toBe('function');

            payload.onOpen();
            expect(hostApp.open).toHaveBeenCalledWith(expect.objectContaining({
                ws: 'sd',
                subview: 'studio',
                sessionId: expect.any(String),
            }));
        } finally {
            lens.destroy();
        }
    });

    test('show({ sessionId }) switches to the requested session and dismisses its background notice', async () => {
        const { ctx, hostApp, imageService } = createStudioTestHarness();
        const store = createStudioSessionStore(ctx);
        const s1 = createStudioSession({ title: 'Session One', presetId: 'preset_1' });
        s1.messages.push({ id: 'm1', role: 'user', content: 'First prompt', createdAt: 100 });
        await store.saveSession(s1);
        await new Promise(resolve => setTimeout(resolve, 5));
        const s2 = createStudioSession({ title: 'Session Two', presetId: 'preset_1' });
        s2.messages.push({ id: 'm2', role: 'user', content: 'Second prompt', createdAt: 200 });
        await store.saveSession(s2);

        const host = document.createElement('div');
        document.body.appendChild(host);
        const lens = mountSdLens({ container: host, hostApp, getContext: () => ctx, imageService });
        await flushMicrotasks();

        try {
            expect(host.textContent).toContain('Second prompt');
            hostApp.dismissBackgroundNotification.mockClear();

            // Switch to characters subview, then jump back directly to s1
            lens.show({ subview: 'characters' });
            await flushMicrotasks();

            lens.show({ subview: 'studio', sessionId: s1.id });
            await flushMicrotasks();
            await flushMicrotasks();

            expect(host.textContent).toContain('First prompt');
            expect(hostApp.dismissBackgroundNotification).toHaveBeenCalledWith(`sd-studio:${s1.id}`);
        } finally {
            lens.destroy();
        }
    });

    test('notifies when gallery regenerate finishes while Workbench is collapsed or on another subview', async () => {
        let resolveImg;
        const { ctx, hostApp, imageService, setHostOpen } = createStudioTestHarness({
            generateImageImpl: () => new Promise((resolve) => { resolveImg = resolve; }),
        });
        const store = createStudioSessionStore(ctx);
        const seeded = createStudioSession({ title: 'Regen Session', presetId: 'preset_1' });
        seeded.images.push({
            id: 'img_1',
            prompt: 'starry harbor',
            imageUrl: '/user/images/_studio/old.png',
            status: 'ready',
            createdAt: 100,
        });
        await store.saveSession(seeded);

        const host = document.createElement('div');
        document.body.appendChild(host);
        const lens = mountSdLens({ container: host, hostApp, getContext: () => ctx, imageService });
        await flushMicrotasks();

        try {
            const regenBtn = host.querySelector('[data-studio-action="regenerate"]');
            expect(regenBtn).not.toBeNull();
            regenBtn.click();
            await flushMicrotasks();

            setHostOpen(false);
            resolveImg('/user/images/_studio/new.png');
            await flushMicrotasks();
            await flushMicrotasks();

            expect(hostApp.notifyBackgroundResult).toHaveBeenCalledTimes(1);
            const payload = hostApp.notifyBackgroundResult.mock.calls[0][0];
            expect(payload.id).toBe(`sd-studio:${seeded.id}`);
            expect(payload.inView).toBe(false);
            expect(payload.error).toBe(false);
            payload.onOpen();
            expect(hostApp.open).toHaveBeenCalledWith({
                ws: 'sd',
                subview: 'studio',
                sessionId: seeded.id,
            });
        } finally {
            lens.destroy();
        }
    });

    test('stays silent on user Stop abort and synchronous preflight validation failure, and avoids duplicate toasts on background failure', async () => {
        // 1. Synchronous preflight rejection (missing preset)
        const h1 = createStudioTestHarness({ presetEnabled: false });
        const host1 = document.createElement('div');
        document.body.appendChild(host1);
        const lens1 = mountSdLens({ container: host1, hostApp: h1.hostApp, getContext: () => h1.ctx, imageService: h1.imageService });
        await flushMicrotasks();
        try {
            const input = host1.querySelector('[data-sd-role="studio-input"]');
            input.value = 'No preset';
            input.dispatchEvent(new Event('input'));
            host1.querySelector('[data-sd-role="studio-send"]').click();
            await flushMicrotasks();
            expect(h1.hostApp.notifyBackgroundResult).not.toHaveBeenCalled();
            expect(h1.hostApp.toast).toHaveBeenCalledTimes(1);
        } finally {
            lens1.destroy();
            host1.remove();
        }

        // 2. User Stop abort -> silent
        const h2 = createStudioTestHarness({
            generateTaskImpl: ({ abortSignal }) => new Promise((_resolve, reject) => {
                abortSignal?.addEventListener('abort', () => reject(new Error('Stopped by user')), { once: true });
            }),
        });
        const host2 = document.createElement('div');
        document.body.appendChild(host2);
        const lens2 = mountSdLens({ container: host2, hostApp: h2.hostApp, getContext: () => h2.ctx, imageService: h2.imageService });
        await flushMicrotasks();
        try {
            const input = host2.querySelector('[data-sd-role="studio-input"]');
            input.value = 'Cancel me';
            input.dispatchEvent(new Event('input'));
            host2.querySelector('[data-sd-role="studio-send"]').click();
            await flushMicrotasks();

            host2.querySelector('[data-sd-role="studio-stop"]').click();
            h2.setHostOpen(false);
            await flushMicrotasks();
            await flushMicrotasks();
            expect(h2.hostApp.notifyBackgroundResult).not.toHaveBeenCalled();
        } finally {
            lens2.destroy();
            host2.remove();
        }

        // 3. Background failure routes to notifyBackgroundResult without duplicate hostApp.toast
        let rejectTask;
        let failAttempts = 0;
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const h3 = createStudioTestHarness({
            generateTaskImpl: () => {
                failAttempts += 1;
                if (failAttempts === 1) {
                    return new Promise((_resolve, reject) => { rejectTask = reject; });
                }
                return Promise.reject(new Error('Image backend down'));
            },
        });
        const host3 = document.createElement('div');
        document.body.appendChild(host3);
        const lens3 = mountSdLens({ container: host3, hostApp: h3.hostApp, getContext: () => h3.ctx, imageService: h3.imageService });
        await flushMicrotasks();
        try {
            const input = host3.querySelector('[data-sd-role="studio-input"]');
            input.value = 'Will fail in background';
            input.dispatchEvent(new Event('input'));
            host3.querySelector('[data-sd-role="studio-send"]').click();
            await flushMicrotasks();

            h3.setHostOpen(false);
            rejectTask(new Error('Image backend down'));
            await flushMicrotasks();
            await flushMicrotasks();

            expect(h3.hostApp.notifyBackgroundResult).toHaveBeenCalledTimes(1);
            expect(h3.hostApp.notifyBackgroundResult.mock.calls[0][0].error).toBe(true);
            expect(h3.hostApp.toast).not.toHaveBeenCalled();
        } finally {
            lens3.destroy();
            host3.remove();
        }
    });

    test('C2: regenerateGalleryImage sets busy, forwards abort signal, prevents concurrent regen, and stays silent on Stop or destroy', async () => {
        let receivedSignal = null;
        let resolveImg;
        const { ctx, hostApp, imageService, setHostOpen } = createStudioTestHarness({
            generateImageImpl: (_prompt, opts) => {
                receivedSignal = opts?.signal || null;
                return new Promise((resolve, reject) => {
                    resolveImg = resolve;
                    opts?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
                });
            },
        });
        const store = createStudioSessionStore(ctx);
        const seeded = createStudioSession({ title: 'Busy Regen', presetId: 'preset_1' });
        seeded.images.push({
            id: 'img_1',
            prompt: 'misty pier',
            imageUrl: '/user/images/_studio/old.png',
            status: 'ready',
            createdAt: 100,
        });
        await store.saveSession(seeded);

        const host = document.createElement('div');
        document.body.appendChild(host);
        const lens = mountSdLens({ container: host, hostApp, getContext: () => ctx, imageService });
        await flushMicrotasks();

        try {
            const regenBtn = host.querySelector('[data-studio-action="regenerate"]');
            regenBtn.click();
            await flushMicrotasks();

            // While regenerating, UI enters busy state (Stop button shown, regenerate disabled, second click ignored)
            expect(host.querySelector('[data-sd-role="studio-stop"]')).not.toBeNull();
            expect(host.querySelector('[data-studio-action="regenerate"]').disabled).toBe(true);
            expect(imageService.generate).toHaveBeenCalledTimes(1);
            expect(receivedSignal).not.toBeNull();

            // Clicking Stop aborts regeneration and emits no background notification
            host.querySelector('[data-sd-role="studio-stop"]').click();
            setHostOpen(false);
            await flushMicrotasks();
            await flushMicrotasks();

            expect(receivedSignal.aborted).toBe(true);
            expect(hostApp.notifyBackgroundResult).not.toHaveBeenCalled();

            // Starting regeneration again and destroying lens must abort and never notify or persist
            setHostOpen(true);
            host.querySelector('[data-studio-action="regenerate"]').click();
            await flushMicrotasks();
            lens.destroy();
            resolveImg?.('/user/images/_studio/late.png');
            await flushMicrotasks();
            await flushMicrotasks();
            expect(hostApp.notifyBackgroundResult).not.toHaveBeenCalled();
        } finally {
            lens.destroy();
        }
    });

    test('C3: standalone popup mode without notifyBackgroundResult still surfaces error toast on background failure, and inView unfocused failure shows both toast and system notification', async () => {
        // 1. Standalone popup hostApp (no notifyBackgroundResult)
        let rejectStandalone;
        let standaloneAttempts = 0;
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const hStandalone = createStudioTestHarness({
            generateTaskImpl: () => {
                standaloneAttempts += 1;
                if (standaloneAttempts === 1) {
                    return new Promise((_resolve, reject) => { rejectStandalone = reject; });
                }
                return Promise.reject(new Error('standalone failure'));
            },
        });
        const popupHostApp = { toast: jest.fn(), isCompact: () => false, collapse: jest.fn() };
        const host1 = document.createElement('div');
        document.body.appendChild(host1);
        const lens1 = mountSdLens({ container: host1, hostApp: popupHostApp, getContext: () => hStandalone.ctx, imageService: hStandalone.imageService });
        await flushMicrotasks();
        try {
            const input = host1.querySelector('[data-sd-role="studio-input"]');
            input.value = 'Fail in standalone';
            input.dispatchEvent(new Event('input'));
            host1.querySelector('[data-sd-role="studio-send"]').click();
            await flushMicrotasks();

            // Switch to another subview (not inView) while failing
            lens1.show({ subview: 'characters' });
            rejectStandalone(new Error('standalone failure'));
            await flushMicrotasks();
            await flushMicrotasks();

            expect(popupHostApp.toast).toHaveBeenCalledWith(expect.stringContaining('standalone failure'), { error: true });
        } finally {
            lens1.destroy();
            host1.remove();
        }

        // 2. Workbench mode: inView=true but page unfocused -> shows error toast AND calls notifyBackgroundResult for system notification
        let rejectUnfocused;
        let unfocusedAttempts = 0;
        const hUnfocused = createStudioTestHarness({
            generateTaskImpl: () => {
                unfocusedAttempts += 1;
                if (unfocusedAttempts === 1) {
                    return new Promise((_resolve, reject) => { rejectUnfocused = reject; });
                }
                return Promise.reject(new Error('unfocused failure'));
            },
        });
        const host2 = document.createElement('div');
        document.body.appendChild(host2);
        const lens2 = mountSdLens({ container: host2, hostApp: hUnfocused.hostApp, getContext: () => hUnfocused.ctx, imageService: hUnfocused.imageService });
        await flushMicrotasks();
        try {
            const input = host2.querySelector('[data-sd-role="studio-input"]');
            input.value = 'Fail while unfocused';
            input.dispatchEvent(new Event('input'));
            host2.querySelector('[data-sd-role="studio-send"]').click();
            await flushMicrotasks();

            setPageVisibility('hidden', false);
            rejectUnfocused(new Error('unfocused failure'));
            await flushMicrotasks();
            await flushMicrotasks();

            expect(hUnfocused.hostApp.toast).toHaveBeenCalledWith(expect.stringContaining('unfocused failure'), { error: true });
            expect(hUnfocused.hostApp.notifyBackgroundResult).toHaveBeenCalledTimes(1);
            expect(hUnfocused.hostApp.notifyBackgroundResult.mock.calls[0][0]).toEqual(expect.objectContaining({
                inView: true,
                error: true,
            }));
        } finally {
            lens2.destroy();
            host2.remove();
        }
    });

    test('I2: runTurn reports error:true when visualReview is off and all generated images fail', async () => {
        let resolveTask;
        const { ctx, hostApp, imageService, setHostOpen } = createStudioTestHarness({
            generateTaskImpl: () => new Promise((resolve) => { resolveTask = resolve; }),
            generateImageImpl: async () => {
                throw new Error('VRAM OOM');
            },
        });

        const host = document.createElement('div');
        document.body.appendChild(host);
        const lens = mountSdLens({ container: host, hostApp, getContext: () => ctx, imageService });
        await flushMicrotasks();

        try {
            const input = host.querySelector('[data-sd-role="studio-input"]');
            input.value = 'Fail all images';
            input.dispatchEvent(new Event('input'));
            host.querySelector('[data-sd-role="studio-send"]').click();
            await flushMicrotasks();

            setHostOpen(false);
            resolveTask({
                assistantText: '',
                toolCalls: [{ id: 'tc_fail', name: 'generate_image', args: { prompt: 'huge canvas' } }],
            });
            await flushMicrotasks();
            await flushMicrotasks();

            expect(hostApp.notifyBackgroundResult).toHaveBeenCalledTimes(1);
            const payload = hostApp.notifyBackgroundResult.mock.calls[0][0];
            expect(payload.error).toBe(true);
            expect(payload.statusText).toBe('Image Studio request failed');
            expect(payload.previewText).toContain('VRAM OOM');
        } finally {
            lens.destroy();
        }
    });
});
