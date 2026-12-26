import { describe, expect, test } from '@jest/globals';
import { Buffer } from 'node:buffer';

import { FontValidationError } from '../../src/fonts/errors.js';
import {
    detectFontBinaryFormat,
    parseSanitizedFontFaces,
    validateRemoteFontUrl,
} from '../../src/fonts/css-sanitizer.js';

describe('font binary signature detection and URL validation', () => {
    test('detects woff2, woff, ttf, and otf magic bytes and rejects non-fonts', () => {
        expect(detectFontBinaryFormat(Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01]))).toBe('woff2');
        expect(detectFontBinaryFormat(Buffer.from([0x77, 0x4f, 0x46, 0x46, 0x00, 0x01]))).toBe('woff');
        expect(detectFontBinaryFormat(Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x10]))).toBe('ttf');
        expect(detectFontBinaryFormat(Buffer.from('true\x00\x00', 'ascii'))).toBe('ttf');
        expect(detectFontBinaryFormat(Buffer.from('OTTO\x00\x00', 'ascii'))).toBe('otf');

        // Reject TTC collections, HTML, and truncated files
        expect(detectFontBinaryFormat(Buffer.from('ttcf\x00\x01\x00\x00', 'ascii'))).toBeNull();
        expect(detectFontBinaryFormat(Buffer.from('<html><body>nope</body></html>', 'utf8'))).toBeNull();
        expect(detectFontBinaryFormat(Buffer.from([0x77, 0x4f]))).toBeNull();
    });

    test('validates remote font URLs and rejects unsafe protocols or embedded credentials', () => {
        expect(validateRemoteFontUrl('https://fonts.googleapis.com/css2?family=Inter').url)
            .toBe('https://fonts.googleapis.com/css2?family=Inter');

        expect(() => validateRemoteFontUrl('')).toThrow(FontValidationError);
        expect(() => validateRemoteFontUrl('file:///etc/passwd')).toThrow(FontValidationError);
        expect(() => validateRemoteFontUrl('javascript:alert(1)')).toThrow(FontValidationError);
        expect(() => validateRemoteFontUrl('https://user:pass@example.com/font.css')).toThrow(FontValidationError);
    });
});

describe('parseSanitizedFontFaces', () => {
    test('extracts @font-face rules, resolves relative URLs, preserves unicode-range, and strips all non-font-face CSS', () => {
        const hostileAndValidCss = `
            /* comment */
            @import url("https://evil.example/steal.css");
            body { display: none !important; }
            input[value^="sk-"] { background: url("https://evil.example/leak"); }
            @media screen { body { color: red; } }

            @font-face {
                font-family: "LXGW WenKai Screen";
                font-style: normal;
                font-weight: 400;
                font-display: swap;
                src: local("IgnoredLocal"), url("./chunks/0.woff2") format("woff2"), url("data:font/woff2;base64,AAAA");
                unicode-range: U+4E00-4FFF, U+3000-303F;
                background-image: url("https://evil.example/ignored");
            }

            @font-face {
                font-family: 'LXGW WenKai Screen';
                font-style: normal;
                font-weight: 400 700;
                src: url("../shared/1.woff2?v=2") format('woff2');
                unicode-range: U+5000-5FFF;
            }
        `;

        const result = parseSanitizedFontFaces(
            hostileAndValidCss,
            'https://cdn.example.com/fonts/lxgw/result.css',
        );

        expect(result.families).toHaveLength(1);
        expect(result.families[0].originalFamily).toBe('LXGW WenKai Screen');
        expect(result.families[0].faces).toEqual([
            {
                src: [{ url: 'https://cdn.example.com/fonts/lxgw/chunks/0.woff2', format: 'woff2' }],
                weight: '400',
                style: 'normal',
                display: 'swap',
                unicodeRange: 'U+4E00-4FFF, U+3000-303F',
            },
            {
                src: [{ url: 'https://cdn.example.com/fonts/shared/1.woff2?v=2', format: 'woff2' }],
                weight: '400 700',
                style: 'normal',
                display: 'swap',
                unicodeRange: 'U+5000-5FFF',
            },
        ]);
    });

    test('groups multiple font families cleanly in source order', () => {
        const css = `
            @font-face {
                font-family: "Font Alpha";
                src: url("https://cdn.example.com/alpha.woff2") format("woff2");
            }
            @font-face {
                font-family: "Font Beta";
                src: url("https://cdn.example.com/beta.ttf") format("truetype");
            }
            @font-face {
                font-family: "Font Alpha";
                font-weight: 700;
                src: url("https://cdn.example.com/alpha-bold.woff2") format("woff2");
            }
        `;
        const result = parseSanitizedFontFaces(css, 'https://cdn.example.com/bundle.css');
        expect(result.families.map(f => f.originalFamily)).toEqual(['Font Alpha', 'Font Beta']);
        expect(result.families[0].faces).toHaveLength(2);
        expect(result.families[1].faces).toHaveLength(1);
        expect(result.families[1].faces[0].src[0].format).toBe('truetype');
    });

    test('drops loopback/private-IP face URLs, javascript URLs, and throws when no valid @font-face remains', () => {
        const blockedCss = `
            @font-face {
                font-family: "InternalProbe";
                src: url("http://127.0.0.1:8000/secret.woff2") format("woff2");
            }
            @font-face {
                font-family: "LocalhostProbe";
                src: url("http://localhost:8000/secret.woff2") format("woff2");
            }
            @font-face {
                font-family: "LanProbe";
                src: url("http://192.168.1.10/secret.woff2") format("woff2");
            }
            @font-face {
                font-family: "JsProbe";
                src: url("javascript:alert(1)");
            }
        `;
        expect(() => parseSanitizedFontFaces(blockedCss, 'https://cdn.example.com/a.css')).toThrow(FontValidationError);
        expect(() => parseSanitizedFontFaces('body { color: blue; }', 'https://cdn.example.com/a.css')).toThrow(FontValidationError);
    });
});
