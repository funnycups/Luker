// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { createActivityGuardRegistry } from '../../public/scripts/activity-guard.js';
import { createCaptionController } from '../../public/scripts/extensions/caption/caption-controller.js';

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

describe('Caption controller activity guard leases', () => {
    let registry;
    let activeGuardApi;
    let currentChat;
    let doCaptionRequestImpl;
    let controller;

    beforeEach(() => {
        registry = createActivityGuardRegistry();
        activeGuardApi = makeActivityGuardApi(registry);
        currentChat = [];
        doCaptionRequestImpl = async () => ({ caption: 'A scenic sunset.' });

        const context = {
            name1: 'User',
            name2: 'Char',
            get chat() {
                return currentChat;
            },
            get activityGuard() {
                return activeGuardApi;
            },
        };

        controller = createCaptionController({
            getSettings: () => ({ source: 'multimodal', template: '[{{caption}}]' }),
            getContext: () => context,
            isTrueBoolean: (v) => v === true || v === 'true',
            ensureImageFormatSupported: async (f) => f,
            getBase64Async: async () => 'data:image/png;base64,AAAA',
            getFileExtension: () => 'png',
            saveBase64AsFile: async () => '/user/images/out.png',
            isVideoCaptioningAvailable: () => false,
            doCaptionRequest: (...args) => doCaptionRequestImpl(...args),
            wrapCaptionTemplate: async (caption) => `[${caption}]`,
            sendCaptionedMessage: async () => {},
            setSpinnerIcon: () => {},
            setImageIcon: () => {},
            MEDIA_TYPE: { IMAGE: 'image', VIDEO: 'video', AUDIO: 'audio' },
            t: (strings, ...values) => strings.reduce((out, str, idx) => out + str + (values[idx] ?? ''), ''),
            getToastr: () => ({ error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() }),
            fetchImpl: async () => ({ ok: true, status: 200, blob: async () => new Blob(['img'], { type: 'image/png' }) }),
        });
    });

    afterEach(() => {
        const leftover = registry.getActiveActivities();
        if (leftover.length > 0) {
            throw new Error(`Leaked activity leases after test: ${JSON.stringify(leftover)}`);
        }
    });

    test('captionExistingMessage acquires single caption:run chat lease and releases', async () => {
        const captionStarted = deferred();
        const captionGate = deferred();
        doCaptionRequestImpl = jest.fn(() => {
            captionStarted.resolve();
            return captionGate.promise;
        });

        const message = {
            mes: '',
            extra: {
                media: [{ url: '/user/images/pic.png', type: 'image', source: 'upload', captioned: false }],
            },
        };

        const runPromise = controller.captionExistingMessage(message, 0);
        await captionStarted.promise;

        expect(registry.getActiveActivities()).toEqual([
            expect.objectContaining({
                source: 'caption:run',
                label: expect.stringMatching(/\S/),
                scope: 'chat',
                guardUnload: true,
                guardChatSwitch: true,
                keepAlive: true,
            }),
        ]);

        captionGate.resolve({ caption: 'A sunlit garden.' });
        await runPromise;

        expect(message.mes).toBe('[A sunlit garden.]');
        expect(registry.getActiveActivities()).toEqual([]);
    });

    test('captionCommandCallback acquires caption:run only during active mesId/onchange captioning and never while file picker waits', async () => {
        currentChat = [{ mes: 'no url', extra: { media: [{ type: 'audio', url: '/a.mp3' }] } }];
        await expect(controller.captionCommandCallback({ mesId: 0, quiet: 'true' }, 'Describe')).resolves.toBe('');
        expect(registry.getActiveActivities()).toEqual([]);

        const captionStarted = deferred();
        const captionGate = deferred();
        doCaptionRequestImpl = jest.fn(() => {
            captionStarted.resolve();
            return captionGate.promise;
        });

        currentChat = [{
            mes: 'hi',
            extra: {
                media: [{ url: '/user/images/msg.png', type: 'image', source: 'upload' }],
            },
        }];

        const cmdPromise = controller.captionCommandCallback({ mesId: 0, quiet: 'true' }, 'Describe');
        await captionStarted.promise;

        expect(registry.getActiveActivities()).toEqual([
            expect.objectContaining({
                source: 'caption:run',
                label: expect.stringMatching(/\S/),
                scope: 'chat',
            }),
        ]);

        captionGate.resolve({ caption: 'Mountain peak.' });
        await expect(cmdPromise).resolves.toBe('Mountain peak.');
        expect(registry.getActiveActivities()).toEqual([]);
    });
});
