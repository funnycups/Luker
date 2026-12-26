/**
 * @jest-environment jsdom
 */

import { describe, expect, jest, test } from '@jest/globals';
import { emitMessageChanged } from '../public/scripts/extensions/stable-diffusion/illustration/message-events.js';
import {
    escapeHtml,
    buildImageTag,
    buildFailedTag,
    stripIllustrationMarkup,
    findInsertionPoint,
    insertTagsAtAnchors,
    isAllowedImagePath,
    replaceIllustrationMarkup,
} from '../public/scripts/extensions/stable-diffusion/illustration/message.js';
import { GenerationQueue } from '../public/scripts/extensions/stable-diffusion/illustration/queue.js';
import { createImageService } from '../public/scripts/extensions/stable-diffusion/illustration/image-service.js';
import {
    createIllustrationRecord,
    getIllustrationRecord,
    appendIllustrationRecords,
    removeIllustrationRecord,
    applyIllustrationResult,
    syncMessageSwipeData,
    clearSwipeIllustrationRecords,
    getFailedIllustrationRecords,
    renderFailedIllustrationMarkup,
} from '../public/scripts/extensions/stable-diffusion/illustration/records.js';

describe('illustration message events', () => {
    test('announces an edited message before the generic update', async () => {
        const events = [];
        const context = {
            eventSource: {
                emit: jest.fn(async (...args) => { events.push(args); }),
            },
            eventTypes: {
                MESSAGE_EDITED: 'message_edited',
                MESSAGE_UPDATED: 'message_updated',
            },
        };

        await emitMessageChanged(context, 7);

        expect(events).toEqual([
            ['message_edited', 7, null],
            ['message_updated', 7],
        ]);
    });
});

describe('illustration message markup', () => {
    test('escapes attribute text', () => {
        expect(escapeHtml('a"b<c>&')).toBe('a&quot;b&lt;c&gt;&amp;');
    });

    test('builds an image tag with data id and width', () => {
        const html = buildImageTag({ id: 'ill_1', imageUrl: '/user/images/a.png', prompt: '1girl, "smile"', width: 80 });
        expect(html).toContain('data-illustration-id="ill_1"');
        expect(html).toContain('src="/user/images/a.png"');
        expect(html).toContain('width: 80%');
        expect(html).toContain('&quot;smile&quot;');
    });

    test('builds a failed placeholder without truncating long prompts', () => {
        const longPrompt = 'cinematic lantern-lit harbor under monsoon rain with detailed rigging and reflections across wet stone';
        const html = buildFailedTag({ id: 'ill_1', prompt: longPrompt, error: 'boom' });
        expect(html).toContain('data-illustration-id="ill_1"');
        expect(html).toContain(longPrompt);
    });

    test('strips only illustration markup', () => {
        const text = 'a<img src="/user/images/1.png" data-illustration-id="x">b'
            + '<img src="/user/images/2.png">c<span data-illustration-id="y">bad</span>d';
        expect(stripIllustrationMarkup(text)).toBe('ab<img src="/user/images/2.png">cd');
    });

    test('finds the first ordered anchor pair with whitespace tolerance', () => {
        const text = 'garden.  The lantern glowed. garden. The lantern glowed.';
        expect(findInsertionPoint(text, 'garden.', 'The lantern')).toBe(8);
    });

    test('inserts left to right and appends missing anchors', () => {
        const text = 'alpha beta gamma delta';
        const result = insertTagsAtAnchors(text, [
            { id: 'b', html: '<b>', insertAfter: 'gamma', insertBefore: 'delta' },
            { id: 'a', html: '<a>', insertAfter: 'alpha', insertBefore: 'beta' },
            { id: 'c', html: '<c>', insertAfter: 'missing', insertBefore: 'none' },
        ]);
        expect(result.text).toContain('alpha <a> beta');
        expect(result.text).toContain('gamma <b> delta');
        expect(result.text.endsWith('<c>')).toBe(true);
        expect(result.missing).toEqual(['c']);
    });

    test('rejects non-local image paths', () => {
        expect(isAllowedImagePath('/user/images/a.png')).toBe(true);
        expect(isAllowedImagePath('user/images/a.png')).toBe(true);
        expect(isAllowedImagePath('javascript:alert(1)')).toBe(false);
    });

    test('replaces one illustration marker by id', () => {
        const text = 'a<img src="/user/images/1.png" data-illustration-id="x">b'
            + '<img src="/user/images/2.png" data-illustration-id="y">c';
        expect(replaceIllustrationMarkup(text, 'x', '<img src="/user/images/3.png" data-illustration-id="z">'))
            .toBe('a<img src="/user/images/3.png" data-illustration-id="z">b'
                + '<img src="/user/images/2.png" data-illustration-id="y">c');
    });
});

describe('illustration queue and image service', () => {
    test('respects max concurrency and starts queued work after completion', async () => {
        const queue = new GenerationQueue({ maxConcurrent: 1, minInterval: 0 });
        let release;
        const first = queue.schedule(() => new Promise((resolve) => { release = resolve; }));
        const second = queue.schedule(async () => 'second');
        expect(queue.activeCount).toBe(1);
        expect(queue.pendingCount).toBe(1);
        release('first');
        await expect(first).resolves.toBe('first');
        await expect(second).resolves.toBe('second');
    });

    test('uses the configured minimum interval between starts', async () => {
        jest.useFakeTimers();
        const starts = [];
        const queue = new GenerationQueue({ maxConcurrent: 2, minInterval: 100, setTimeoutFn: setTimeout });
        queue.schedule(async () => starts.push(0));
        queue.schedule(async () => starts.push(1));
        expect(starts).toEqual([0]);
        await jest.advanceTimersByTimeAsync(100);
        expect(starts).toEqual([0, 1]);
        jest.useRealTimers();
    });

    test('a rejected task does not stall the queue', async () => {
        const queue = new GenerationQueue({ maxConcurrent: 1, minInterval: 0 });
        await expect(queue.schedule(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
        await expect(queue.schedule(async () => 'ok')).resolves.toBe('ok');
    });

    test('schedules the bridge with prompt, character and signal', async () => {
        const bridge = { generateImage: jest.fn(async () => '/user/images/a.png') };
        const queue = { schedule: (fn) => fn() };
        const service = createImageService({ bridge, queue });
        const controller = new AbortController();
        await expect(service.generate('p', {
            characterName: 'Seraphina', signal: controller.signal,
        })).resolves.toBe('/user/images/a.png');
        expect(bridge.generateImage).toHaveBeenCalledWith('p', {
            characterName: 'Seraphina', signal: controller.signal,
        });
    });

    test('aborting a queued task rejects immediately without waiting for active work', async () => {
        const queue = new GenerationQueue({ maxConcurrent: 1, minInterval: 0 });
        let releaseFirst;
        const first = queue.schedule(() => new Promise(resolve => { releaseFirst = resolve; }));
        const controller = new AbortController();
        const secondWork = jest.fn(async () => 'second');
        const second = queue.schedule(secondWork, { signal: controller.signal });
        expect(queue.activeCount).toBe(1);
        expect(queue.pendingCount).toBe(1);

        controller.abort('cancelled');
        await expect(second).rejects.toMatchObject({ name: 'AbortError' });
        expect(queue.pendingCount).toBe(0);
        expect(secondWork).not.toHaveBeenCalled();

        releaseFirst('first');
        await expect(first).resolves.toBe('first');
    });

    test('getCapabilitiesSnapshot delegates to bridge snapshot without calling async getCapabilities', () => {
        const snapshot = { supportsSourceImage: true, supportsCharacterReference: false };
        const bridge = {
            getCapabilities: jest.fn(async () => { throw new Error('must not call async'); }),
            getCapabilitiesSnapshot: jest.fn(() => snapshot),
            generateImage: jest.fn(),
        };
        const service = createImageService({ bridge, queue: new GenerationQueue() });
        expect(service.getCapabilitiesSnapshot()).toBe(snapshot);
        expect(bridge.getCapabilities).not.toHaveBeenCalled();
    });
});

describe('illustration records', () => {
    function makeMessage() {
        return {
            mes: 'alpha beta gamma delta',
            swipe_id: 0,
            swipes: ['alpha beta gamma delta'],
            swipe_info: [{ extra: {} }],
            extra: {},
        };
    }

    test('applies records inline and syncs the current swipe', () => {
        const message = makeMessage();
        const record = createIllustrationRecord({
            id: 'ill_1', prompt: 'p', imageUrl: '/user/images/a.png', status: 'ready',
            error: '', parentId: null, anchorAfter: 'alpha', anchorBefore: 'beta', createdAt: 1,
        });
        const result = applyIllustrationResult({
            message, records: [record], imageDisplayWidth: 100, ensureSwipes: () => {},
        });
        expect(result.inserted).toEqual(['ill_1']);
        expect(message.mes).toContain('data-illustration-id="ill_1"');
        expect(message.extra.illustrations).toHaveLength(1);
        expect(message.swipes[0]).toBe(message.mes);
        expect(message.swipe_info[0].extra.illustrations).toHaveLength(1);
    });

    test('failed records stay in memory and never enter message text', () => {
        const message = makeMessage();
        const record = createIllustrationRecord({
            id: 'ill_1', prompt: 'p', imageUrl: '', status: 'failed', error: 'boom',
            parentId: null, anchorAfter: 'alpha', anchorBefore: 'beta', createdAt: 1,
        });
        applyIllustrationResult({
            message, records: [record], imageDisplayWidth: 100, ensureSwipes: () => {},
        });

        expect(message.mes).toBe('alpha beta gamma delta');
        expect(message.extra.illustrations).toBeUndefined();
        expect(getIllustrationRecord(message, 'ill_1')).toBe(record);
        expect(JSON.stringify(message)).not.toContain('ill_1');
        expect(message.swipe_info[0].extra.illustrations).toBeUndefined();

        const rendered = renderFailedIllustrationMarkup(message.mes, message, {
            failedLabel: 'Image generation failed',
        });
        expect(rendered).toContain('Image generation failed');
        expect(rendered).toContain('data-illustration-id="ill_1"');
    });

    test('a mixed batch persists only ready records', () => {
        const message = makeMessage();
        const ready = createIllustrationRecord({
            id: 'ill_ready', prompt: 'ok', imageUrl: '/user/images/ok.png', status: 'ready',
            parentId: null, anchorAfter: 'alpha', anchorBefore: 'beta', createdAt: 1,
        });
        const failed = createIllustrationRecord({
            id: 'ill_failed', prompt: 'bad', imageUrl: '', status: 'failed', error: 'boom',
            parentId: null, anchorAfter: 'beta', anchorBefore: 'gamma', createdAt: 2,
        });
        applyIllustrationResult({
            message, records: [ready, failed], imageDisplayWidth: 100, ensureSwipes: () => {},
        });

        expect(message.extra.illustrations.map(record => record.id)).toEqual(['ill_ready']);
        expect(getFailedIllustrationRecords(message).map(record => record.id)).toEqual(['ill_failed']);
        expect(JSON.stringify(message.extra)).not.toContain('ill_failed');
        expect(message.mes).toContain('data-illustration-id="ill_ready"');
        expect(message.mes).not.toContain('data-illustration-id="ill_failed"');
    });

    test('removing a record removes its descendants and keeps ancestors', () => {
        const message = makeMessage();
        const parent = createIllustrationRecord({ id: 'p', prompt: 'p', imageUrl: '/user/images/p.png', status: 'ready', error: '', parentId: null, anchorAfter: 'a', anchorBefore: 'b', createdAt: 1 });
        const child = createIllustrationRecord({ id: 'c', prompt: 'c', imageUrl: '/user/images/c.png', status: 'ready', error: '', parentId: 'p', anchorAfter: 'a', anchorBefore: 'b', createdAt: 2 });
        appendIllustrationRecords(message, [parent, child]);
        expect(getIllustrationRecord(message, 'c')).not.toBeNull();
        const removed = removeIllustrationRecord(message, 'c');
        expect(removed.map(r => r.id)).toEqual(['c']);
        expect(getIllustrationRecord(message, 'p')).not.toBeNull();
    });

    test('a freshly generated swipe drops records copied from the previous swipe', () => {
        const message = makeMessage();
        const record = createIllustrationRecord({
            id: 'ill_1', prompt: 'p', imageUrl: '/user/images/a.png', status: 'ready',
            parentId: null, anchorAfter: 'alpha', anchorBefore: 'beta', createdAt: 1,
        });
        appendIllustrationRecords(message, [record]);
        message.swipe_id = 1;
        message.mes = '...';
        message.swipes = ['alpha beta', '...'];
        message.swipe_info = [
            { extra: { illustrations: [record] } },
            { extra: { illustrations: [record] } },
        ];

        const removed = clearSwipeIllustrationRecords(message);

        expect(removed).toEqual([record]);
        expect(message.extra.illustrations).toBeUndefined();
        expect(message.swipe_info[1].extra.illustrations).toBeUndefined();
        expect(message.swipe_info[0].extra.illustrations).toHaveLength(1);
    });

    test('clearing copied records does not materialize a pending swipe slot', () => {
        const message = makeMessage();
        const record = createIllustrationRecord({
            id: 'ill_1', prompt: 'p', imageUrl: '/user/images/a.png', status: 'ready',
            parentId: null, anchorAfter: 'alpha', anchorBefore: 'beta', createdAt: 1,
        });
        appendIllustrationRecords(message, [record]);
        message.swipe_id = 1;
        message.mes = '';
        message.swipes = ['alpha beta'];
        message.swipe_info = [{ extra: { illustrations: [record] } }];

        clearSwipeIllustrationRecords(message);

        expect(message.extra.illustrations).toBeUndefined();
        expect(message.swipes).toHaveLength(1);
        expect(message.swipe_info).toHaveLength(1);
    });

    test('swipe sync clones extra into the current swipe info', () => {
        const message = makeMessage();
        message.mes = 'changed';
        syncMessageSwipeData(message, () => {});
        expect(message.swipes[0]).toBe('changed');
        expect(message.swipe_info[0].extra).toEqual(message.extra);
    });

    test('records keep their own copy of the LoRA selection', () => {
        const loras = [{ name: 'a.safetensors', weight: 0.8 }];
        const record = createIllustrationRecord({ id: 'ill_1', prompt: 'p', loras });

        expect(record.loras).toEqual([{ name: 'a.safetensors', weight: 0.8 }]);
        expect(record.loras).not.toBe(loras);
        expect(record.loras[0]).not.toBe(loras[0]);

        loras[0].weight = 2;
        loras.push({ name: 'b.safetensors', weight: 1 });
        expect(record.loras).toEqual([{ name: 'a.safetensors', weight: 0.8 }]);
    });

    test('records default to an empty LoRA selection', () => {
        expect(createIllustrationRecord({ id: 'ill_1', prompt: 'p' }).loras).toEqual([]);
        expect(createIllustrationRecord({ id: 'ill_2', prompt: 'p', loras: null }).loras).toEqual([]);
    });
});
