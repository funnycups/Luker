// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { createActivityGuardRegistry } from '../../public/scripts/activity-guard.js';
import { createIllustrationPipeline } from '../../public/scripts/extensions/stable-diffusion/illustration/pipeline.js';
import { createImageService } from '../../public/scripts/extensions/stable-diffusion/illustration/image-service.js';
import { GenerationQueue } from '../../public/scripts/extensions/stable-diffusion/illustration/queue.js';

function flushAsync() {
    return new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function makeActivityGuardApi(reg) {
    return Object.freeze({
        acquire: reg.acquireActivityLease,
        run: reg.withActivityLease,
        hasUnloadGuard: reg.hasUnloadGuard,
        hasChatSwitchGuard: reg.hasChatSwitchGuard,
        hasKeepAliveHold: reg.hasKeepAliveHold,
        list: reg.getActiveActivities,
        subscribe: reg.subscribeActivityGuard,
    });
}

function tTag(strings, ...values) {
    return strings.reduce((out, str, idx) => out + str + (values[idx] ?? ''), '');
}

let registry;

beforeEach(() => {
    registry = createActivityGuardRegistry();
});

afterEach(() => {
    const leftover = registry.getActiveActivities();
    if (leftover.length > 0) {
        throw new Error(`Leaked activity leases after test: ${JSON.stringify(leftover)}`);
    }
});

describe('Auto Illustration & Studio activity guard leases', () => {
    const SETTINGS = {
        enabled: true,
        autoGenerate: true,
        currentPresetId: 'p',
        presets: [{ id: 'p', illustrationPrompt: 'TASK', studioPrompt: 'STUDIO', llm: { apiPresetName: '', llmPresetName: '' } }],
        contextMessageCount: 0,
        maxConcurrentGenerations: 1,
        minGenerationInterval: 0,
        imageDisplayWidth: 100,
    };

    test('pipeline.runForMessage holds sd:illustration chat lease through saveChat, suppresses inner sd:image lease, and aborts cleanly on cancel', async () => {
        const promptGate = deferred();
        const saveGate = deferred();
        const bridgeGenerateCalls = [];
        const notifyErrors = [];

        const message = {
            name: 'Iris',
            is_user: false,
            is_system: false,
            mes: 'alpha beta',
            send_date: 1,
            original_avatar: 'iris.png',
            swipe_id: 0,
            swipes: ['alpha beta'],
            swipe_info: [{ extra: {} }],
        };
        const chat = [message];
        const context = {
            chat,
            chatId: 'chat-ill-1',
            activityGuard: makeActivityGuardApi(registry),
            generateTask: jest.fn(async () => promptGate.promise),
        };

        const bridge = {
            getAvailableLoras: async () => ({ names: [], includeWeight: false }),
            getCapabilities: async () => null,
            generateImage: jest.fn(async (_prompt, opts) => {
                bridgeGenerateCalls.push(opts);
                // Emulate SD bridge behavior: if skipActivityLease is NOT true, acquire sd:image.
                if (!opts?.skipActivityLease) {
                    const release = context.activityGuard.acquire({
                        source: 'sd:image',
                        label: 'Image generation',
                        scope: opts?.attribution === 'none' ? 'global' : 'chat',
                    });
                    try {
                        return '/user/images/ill_1.png';
                    } finally {
                        release();
                    }
                }
                return '/user/images/ill_1.png';
            }),
        };
        const queue = new GenerationQueue({ maxConcurrent: 1, minInterval: 0 });
        const imageService = createImageService({ bridge, queue, context });

        const pipeline = createIllustrationPipeline({
            context,
            imageService,
            settings: SETTINGS,
            hooks: {
                toast: () => {},
                notifyError: (msg) => notifyErrors.push(String(msg)),
                t: tTag,
                saveChat: async () => saveGate.promise,
                updateMessageBlock: () => {},
                ensureSwipes: () => {},
                getChatId: () => 'chat-ill-1',
                getChat: () => chat,
            },
        });

        const runPromise = pipeline.runForMessage({ messageId: 0, source: 'manual' });
        await flushAsync();

        expect(registry.hasChatSwitchGuard()).toBe(true);
        expect(registry.getChatSwitchBlockingLabels()).toEqual(['Illustration generation']);
        expect(registry.getActiveActivities()).toEqual([
            expect.objectContaining({
                source: 'sd:illustration',
                label: expect.stringMatching(/\S/),
                scope: 'chat',
            }),
        ]);

        promptGate.resolve({
            toolCalls: [{
                name: 'add_image_prompt',
                args: { prompt: 'harbor dusk', insert_after: 'alpha', insert_before: 'beta' },
            }],
        });
        await flushAsync();

        // Still holding sd:illustration while saveChat is pending!
        expect(bridgeGenerateCalls).toHaveLength(1);
        expect(bridgeGenerateCalls[0].skipActivityLease).toBe(true);
        expect(registry.getChatSwitchBlockingLabels()).toEqual(['Illustration generation']);

        saveGate.resolve();
        await runPromise;

        expect(registry.getActiveActivities()).toEqual([]);
        expect(notifyErrors).toEqual([]);

        // Now verify abort via onCancel during image generation!
        const imageGate = deferred();
        let seenSignal = null;
        bridge.generateImage.mockImplementationOnce(async (_prompt, opts) => {
            seenSignal = opts?.signal;
            opts?.signal?.addEventListener('abort', () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                imageGate.reject(err);
            }, { once: true });
            return imageGate.promise;
        });

        const message2 = {
            name: 'Iris',
            is_user: false,
            is_system: false,
            mes: 'gamma delta',
            send_date: 2,
            original_avatar: 'iris.png',
            swipe_id: 0,
            swipes: ['gamma delta'],
            swipe_info: [{ extra: {} }],
        };
        chat.push(message2);
        context.generateTask.mockResolvedValueOnce({
            toolCalls: [{
                name: 'add_image_prompt',
                args: { prompt: 'storm pier', insert_after: 'gamma', insert_before: 'delta' },
            }],
        });

        const abortRun = pipeline.runForMessage({ messageId: 1, source: 'manual' });
        await flushAsync();
        expect(registry.getActiveActivities()).toEqual([
            expect.objectContaining({ source: 'sd:illustration', scope: 'chat' }),
        ]);

        registry.cancelChatSwitchActivities();
        expect(seenSignal?.aborted).toBe(true);
        await abortRun;

        expect(registry.getActiveActivities()).toEqual([]);
        expect(notifyErrors).toEqual([]);
        expect(message2.mes).toBe('gamma delta');
    });
});
