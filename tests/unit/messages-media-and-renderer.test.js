// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { MEDIA_DISPLAY, MEDIA_TYPE } from '../../public/scripts/constants.js';
import {
    MESSAGE_MEDIA_LAZY_ROOT_MARGIN,
    MESSAGE_MEDIA_SELECTOR,
    ensureMessageMediaIsArray,
} from '../../public/scripts/messages/media-pipeline.js';
import {
    createMessageRenderer,
    formatCharacterAvatar,
} from '../../public/scripts/messages/renderer.js';
import {
    resetAllRuntimeStores,
    setCharacters,
} from '../../public/scripts/state/index.js';

beforeEach(() => {
    resetAllRuntimeStores();
});

afterEach(() => {
    resetAllRuntimeStores();
    jest.restoreAllMocks();
});

describe('message media pipeline pure helpers', () => {
    test('exports selector and lazy root margin constants verbatim', () => {
        expect(MESSAGE_MEDIA_SELECTOR).toBe('.mes_text img, .mes_text video, .mes_media_wrapper img, .mes_media_wrapper video');
        expect(MESSAGE_MEDIA_LAZY_ROOT_MARGIN).toBe('200px 0px');
    });

    test('ensureMessageMediaIsArray migrates legacy file, image_swipes, image, and video properties and is idempotent', () => {
        const traceSpy = jest.spyOn(console, 'trace').mockImplementation(() => {});

        expect(() => ensureMessageMediaIsArray(null)).not.toThrow();
        expect(() => ensureMessageMediaIsArray({})).not.toThrow();

        const mes = {
            extra: {
                file: { name: 'notes.txt', size: 12 },
                image_swipes: ['/img/a.png', '/img/b.png'],
                image: '/img/b.png',
                video: '/vid/clip.mp4',
            },
        };

        ensureMessageMediaIsArray(mes);

        expect(mes.extra.files).toEqual([{ name: 'notes.txt', size: 12 }]);
        expect(mes.extra.media_display).toBe(MEDIA_DISPLAY.GALLERY);
        expect(mes.extra.media_index).toBe(1);
        expect(mes.extra.media).toEqual([
            { type: MEDIA_TYPE.IMAGE, url: '/img/a.png' },
            { type: MEDIA_TYPE.IMAGE, url: '/img/b.png' },
            { type: MEDIA_TYPE.VIDEO, url: '/vid/clip.mp4' },
        ]);

        // Legacy single properties become non-enumerable, non-configurable getter/setter wrappers.
        for (const prop of ['file', 'image', 'video']) {
            const desc = Object.getOwnPropertyDescriptor(mes.extra, prop);
            expect(desc.enumerable).toBe(false);
            expect(desc.configurable).toBe(false);
            expect(typeof desc.get).toBe('function');
            expect(typeof desc.set).toBe('function');
        }

        expect(mes.extra.file).toEqual({ name: 'notes.txt', size: 12 });
        expect(mes.extra.image).toBe('/img/a.png');
        expect(mes.extra.video).toBe('/vid/clip.mp4');
        mes.extra.image = '/img/ignored.png';
        expect(mes.extra.image).toBe('/img/a.png');
        expect(traceSpy).toHaveBeenCalled();

        // Calling a second time must be idempotent without throwing or duplicating items.
        ensureMessageMediaIsArray(mes);
        expect(mes.extra.files).toHaveLength(1);
        expect(mes.extra.media).toHaveLength(3);
        expect(mes.extra.media_index).toBe(1);
    });
});

describe('message renderer pure helpers', () => {
    function createMinimalRenderer() {
        return createMessageRenderer({
            default_avatar: 'img/ai4.png',
            moment: (ts) => ({
                _ms: Number(ts),
                diff(other, unit, asFloat) {
                    const delta = (this._ms - other._ms) / (unit === 'seconds' ? 1000 : 1);
                    return asFloat ? delta : Math.trunc(delta);
                },
                format() {
                    return `FMT(${this._ms})`;
                },
            }),
            t: (strings, ...values) => strings.reduce((acc, s, i) => acc + s + (values[i] ?? ''), ''),
        });
    }

    test('formatCharacterAvatar and getCharacterAvatar resolve character avatars and fall back to defaultAvatar', () => {
        const renderer = createMinimalRenderer();
        setCharacters([
            { avatar: 'alice.png' },
            { avatar: 'none' },
            {},
        ]);

        expect(formatCharacterAvatar('alice.png')).toBe('characters/alice.png');
        expect(renderer.formatCharacterAvatar('bob.png')).toBe('characters/bob.png');
        expect(renderer.getCharacterAvatar(0)).toBe('characters/alice.png');
        expect(renderer.getCharacterAvatar(1)).toBe('img/ai4.png');
        expect(renderer.getCharacterAvatar(2)).toBe('img/ai4.png');
        expect(renderer.getCharacterAvatar(99)).toBe('img/ai4.png');
    });

    test('formatGenerationTimer formats valid durations with optional TTFT, reasoning, and token rate and handles missing or invalid values', () => {
        const renderer = createMinimalRenderer();

        expect(renderer.formatGenerationTimer(null, 2000, 10)).toEqual({});
        expect(renderer.formatGenerationTimer(1000, null, 10)).toEqual({});

        const full = renderer.formatGenerationTimer(1000, 3500, 50, 800, 250);
        expect(full.timerValue).toBe('2.5s');
        expect(full.timerTitle).toBe([
            'Generation queued: FMT(1000)',
            'Reply received: FMT(3500)',
            'Time to generate: 2.5 seconds',
            'Time to first token: 0.25 seconds',
            'Time to think: 0.8 seconds',
            'Token rate: 20.000 t/s',
        ].join('\n'));

        const minimal = renderer.formatGenerationTimer(1000, 2000, 0);
        expect(minimal.timerValue).toBe('1.0s');
        expect(minimal.timerTitle).not.toContain('Time to first token');
        expect(minimal.timerTitle).not.toContain('Time to think');
        expect(minimal.timerTitle).not.toContain('Token rate');

        const negative = renderer.formatGenerationTimer(5000, 2000, 10);
        expect(negative.timerValue).toBe('');
        expect(negative.timerTitle).toContain('Time to generate: -3 seconds');
    });
});
