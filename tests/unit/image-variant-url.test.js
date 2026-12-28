// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from '@jest/globals';

import {
    IMAGE_WIDTH_BUCKETS,
    buildDisplayImageUrl,
    buildOriginalImageUrl,
    isVariantEligibleImageUrl,
    pickImageWidthBucket,
    stripImageVariantParams,
} from '../../public/scripts/util/image-variant-url.js';

const originalLocationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');

afterEach(() => {
    if (originalLocationDescriptor) {
        Object.defineProperty(globalThis, 'location', originalLocationDescriptor);
    } else {
        delete globalThis.location;
    }
});

describe('image-variant-url pure helpers', () => {
    test('IMAGE_WIDTH_BUCKETS exposes the frozen canonical width tiers', () => {
        expect(Object.isFrozen(IMAGE_WIDTH_BUCKETS)).toBe(true);
        expect(IMAGE_WIDTH_BUCKETS).toEqual([320, 640, 960, 1440, 1920]);
    });

    test('pickImageWidthBucket aligns upward to buckets, caps DPR at 2x, and validates inputs', () => {
        expect(pickImageWidthBucket(160, 1)).toBe(320);
        expect(pickImageWidthBucket(160, 2)).toBe(320);
        expect(pickImageWidthBucket(160, 3)).toBe(320);
        expect(pickImageWidthBucket(320, 1)).toBe(320);
        expect(pickImageWidthBucket(320.1, 1)).toBe(640);
        expect(pickImageWidthBucket(320, 3)).toBe(640);
        expect(pickImageWidthBucket(400, 1.5)).toBe(640);
        expect(pickImageWidthBucket(480, 2)).toBe(960);
        expect(pickImageWidthBucket(480, 4)).toBe(960);
        expect(pickImageWidthBucket(481, 2)).toBe(1440);
        expect(pickImageWidthBucket(720, 2)).toBe(1440);
        expect(pickImageWidthBucket(721, 2)).toBe(1920);
        expect(pickImageWidthBucket(2560, 2)).toBe(1920);

        // Invalid DPR falls back to 1x; invalid width returns null.
        expect(pickImageWidthBucket(480)).toBe(640);
        expect(pickImageWidthBucket(480, 0)).toBe(640);
        expect(pickImageWidthBucket(480, -2)).toBe(640);
        expect(pickImageWidthBucket(480, Number.NaN)).toBe(640);
        expect(pickImageWidthBucket(0, 2)).toBeNull();
        expect(pickImageWidthBucket(-100, 2)).toBeNull();
        expect(pickImageWidthBucket(Number.NaN, 2)).toBeNull();
        expect(pickImageWidthBucket(Number.POSITIVE_INFINITY, 2)).toBeNull();
    });

    test('isVariantEligibleImageUrl accepts managed static paths and rejects characters, animated, video, blob, data, external, and original=1 URLs', () => {
        const eligible = [
            '/user/images/Alice/scene.png',
            'user/images/Alice/scene.jpg',
            './user/images/Alice/scene.jpeg',
            '/backgrounds/forest.webp',
            'backgrounds/cabin.bmp',
            '/assets/theme/banner.PNG',
            'assets/theme/icon.JPEG',
            '/User%20Avatars/me.png',
            'User%20Avatars/me.webp',
            '/User Avatars/me.jpg',
            'User Avatars/me.png',
            '/user/images/Alice/scene.png?v=2&w=640#preview',
            '/user/images/Alice/scene.png?original=0',
        ];
        for (const url of eligible) {
            expect(isVariantEligibleImageUrl(url)).toBe(true);
        }

        const rejected = [
            '',
            '   ',
            null,
            undefined,
            '/characters/Alice.png',
            'characters/Alice.png',
            '/user/images/../characters/Alice.png',
            '/user/images/Alice/anim.gif',
            '/user/images/Alice/anim.apng',
            '/user/images/Alice/vector.svg',
            '/user/images/Alice/clip.mp4',
            '/user/images/Alice/clip.webm',
            '/backgrounds/loop.GIF',
            '/user/images/',
            '/backgrounds/.png',
            '/user/images/Alice/scene.png?original=1',
            '/user/images/Alice/scene.png?v=1&original=1#top',
            'blob:http://localhost:8000/1234-5678',
            'data:image/png;base64,iVBORw0KGgo=',
            'javascript:alert(1)',
            '//cdn.example.com/user/images/Alice/scene.png',
            'https://cdn.example.com/user/images/Alice/scene.png',
            'http://localhost:8000/user/images/Alice/scene.png',
            'url("backgrounds/forest.png")',
        ];
        for (const url of rejected) {
            expect(isVariantEligibleImageUrl(url)).toBe(false);
        }
    });

    test('isVariantEligibleImageUrl accepts same-origin absolute HTTP(S) URLs and rejects cross-origin ones', () => {
        Object.defineProperty(globalThis, 'location', {
            configurable: true,
            value: { origin: 'https://luker.local:8443' },
        });

        expect(isVariantEligibleImageUrl('https://luker.local:8443/user/images/Alice/pic.png')).toBe(true);
        expect(isVariantEligibleImageUrl('https://luker.local:8443/characters/Alice.png')).toBe(false);
        expect(isVariantEligibleImageUrl('https://other.local:8443/user/images/Alice/pic.png')).toBe(false);
        expect(isVariantEligibleImageUrl('http://luker.local:8443/user/images/Alice/pic.png')).toBe(false);
    });

    test('buildDisplayImageUrl appends or updates w while preserving path style, unrelated query params, and hash', () => {
        expect(buildDisplayImageUrl('user/images/Alice/pic%201.png', { maxCssWidth: 160, dpr: 3 }))
            .toBe('user/images/Alice/pic%201.png?w=320');

        expect(buildDisplayImageUrl('/backgrounds/night.jpg?v=4#bg', { maxCssWidth: 480, dpr: 2 }))
            .toBe('/backgrounds/night.jpg?v=4&w=960#bg');

        expect(buildDisplayImageUrl('/user/images/Alice/pic.webp?w=1920&tag=a#sec', { maxCssWidth: 300, dpr: 2 }))
            .toBe('/user/images/Alice/pic.webp?w=640&tag=a#sec');

        Object.defineProperty(globalThis, 'location', {
            configurable: true,
            value: { origin: 'https://luker.local' },
        });
        expect(buildDisplayImageUrl('https://luker.local/assets/card.png?v=1', { maxCssWidth: 700, dpr: 2 }))
            .toBe('https://luker.local/assets/card.png?v=1&w=1440');

        // Ineligible URLs and invalid widths are returned verbatim.
        expect(buildDisplayImageUrl('/characters/Alice.png', { maxCssWidth: 320, dpr: 2 })).toBe('/characters/Alice.png');
        expect(buildDisplayImageUrl('/user/images/a.gif', { maxCssWidth: 320, dpr: 2 })).toBe('/user/images/a.gif');
        expect(buildDisplayImageUrl('/user/images/a.png?original=1', { maxCssWidth: 320, dpr: 2 })).toBe('/user/images/a.png?original=1');
        expect(buildDisplayImageUrl('https://cdn.example.com/user/images/a.png', { maxCssWidth: 320, dpr: 2 }))
            .toBe('https://cdn.example.com/user/images/a.png');
        expect(buildDisplayImageUrl('/user/images/a.png', { maxCssWidth: 0, dpr: 2 })).toBe('/user/images/a.png');
    });

    test('stripImageVariantParams removes only w on managed static images and leaves other params, hashes, and external URLs intact', () => {
        expect(stripImageVariantParams('/user/images/Alice/pic.png?w=640')).toBe('/user/images/Alice/pic.png');
        expect(stripImageVariantParams('user/images/Alice/pic.png?w=640#top')).toBe('user/images/Alice/pic.png#top');
        expect(stripImageVariantParams('/backgrounds/sky.jpg?v=2&w=1440&mode=fit#bg'))
            .toBe('/backgrounds/sky.jpg?v=2&mode=fit#bg');
        expect(stripImageVariantParams('/user/images/Alice/pic.png?w=640&original=1'))
            .toBe('/user/images/Alice/pic.png?original=1');
        expect(stripImageVariantParams('/user/images/Alice/pic.png?v=2')).toBe('/user/images/Alice/pic.png?v=2');

        // External and non-managed URLs keep their own ?w= parameter untouched.
        expect(stripImageVariantParams('https://images.example.com/pic.png?w=640&q=80'))
            .toBe('https://images.example.com/pic.png?w=640&q=80');
        expect(stripImageVariantParams('/characters/Alice.png?w=640')).toBe('/characters/Alice.png?w=640');
        expect(stripImageVariantParams('blob:http://localhost:8000/abc')).toBe('blob:http://localhost:8000/abc');
        expect(stripImageVariantParams(null)).toBe('');
    });

    test('buildOriginalImageUrl constructs ?original=1 without w for managed static images and leaves ineligible URLs untouched', () => {
        expect(buildOriginalImageUrl('/user/images/Alice/pic.png')).toBe('/user/images/Alice/pic.png?original=1');
        expect(buildOriginalImageUrl('user/images/Alice/pic.png?w=640&v=3#raw'))
            .toBe('user/images/Alice/pic.png?v=3&original=1#raw');
        expect(buildOriginalImageUrl('/backgrounds/forest.webp?original=1'))
            .toBe('/backgrounds/forest.webp?original=1');

        expect(buildOriginalImageUrl('/characters/Alice.png')).toBe('/characters/Alice.png');
        expect(buildOriginalImageUrl('/user/images/Alice/anim.gif')).toBe('/user/images/Alice/anim.gif');
        expect(buildOriginalImageUrl('https://cdn.example.com/user/images/pic.png'))
            .toBe('https://cdn.example.com/user/images/pic.png');
        expect(buildOriginalImageUrl('data:image/png;base64,abc')).toBe('data:image/png;base64,abc');
        expect(buildOriginalImageUrl(undefined)).toBe('');
    });
});
