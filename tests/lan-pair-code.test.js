import crypto from 'node:crypto';
import { describe, expect, test } from '@jest/globals';
import {
    BIP39_EN_WORDS,
    resolveBip39WordIndex,
} from '../public/scripts/util/bip39-en.js';
import {
    SHORT_TOKEN_BITS,
    SHORT_TOKEN_MAX,
    decodeLanWordCode,
    encodeLanWordCode,
    formatShortToken,
    isLikelyWordCodeInput,
    parseShortToken,
} from '../public/scripts/util/lan-pair-code.js';

const OFFICIAL_BIP39_EN_SHA256 = '2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda';

describe('BIP-39 English wordlist', () => {
    test('contains the exact official 2048-word frozen lowercase ASCII list with unique 4-char prefixes', () => {
        expect(Object.isFrozen(BIP39_EN_WORDS)).toBe(true);
        expect(BIP39_EN_WORDS).toHaveLength(2048);

        const words = new Set();
        const prefixes = new Set();
        for (const word of BIP39_EN_WORDS) {
            expect(word).toMatch(/^[a-z]+$/);
            words.add(word);
            prefixes.add(word.slice(0, 4));
        }

        expect(words.size).toBe(2048);
        expect(prefixes.size).toBe(2048);

        const digest = crypto
            .createHash('sha256')
            .update(`${BIP39_EN_WORDS.join('\n')}\n`, 'utf8')
            .digest('hex');
        expect(digest).toBe(OFFICIAL_BIP39_EN_SHA256);
    });

    test('resolveBip39WordIndex matches exact words and unique 4-char prefixes when length >= 4', () => {
        expect(resolveBip39WordIndex('abandon')).toBe(0);
        expect(resolveBip39WordIndex('ABANDON')).toBe(0);
        expect(resolveBip39WordIndex('aban')).toBe(0);
        expect(resolveBip39WordIndex('aband')).toBe(0);
        expect(resolveBip39WordIndex('add')).toBe(BIP39_EN_WORDS.indexOf('add'));
        expect(resolveBip39WordIndex('zoo')).toBe(2047);

        expect(resolveBip39WordIndex('aba')).toBe(-1);
        expect(resolveBip39WordIndex('foobar')).toBe(-1);
        expect(resolveBip39WordIndex('zzzz')).toBe(-1);
        expect(resolveBip39WordIndex('')).toBe(-1);
        expect(resolveBip39WordIndex(null)).toBe(-1);
    });
});

describe('short token helpers', () => {
    test('exposes 25-bit bounds and formats/parses canonical 7-char lowercase hex', () => {
        expect(SHORT_TOKEN_BITS).toBe(25);
        expect(SHORT_TOKEN_MAX).toBe(0x1FFFFFF);

        expect(parseShortToken(0)).toBe(0);
        expect(parseShortToken(0x1FFFFFF)).toBe(0x1FFFFFF);
        expect(parseShortToken('0000000')).toBe(0);
        expect(parseShortToken('01a2b3c')).toBe(0x01a2b3c);
        expect(parseShortToken('1FFFFFF')).toBe(0x1FFFFFF);

        expect(formatShortToken(0)).toBe('0000000');
        expect(formatShortToken(0x01a2b3c)).toBe('01a2b3c');
        expect(formatShortToken('1FFFFFF')).toBe('1ffffff');

        for (const invalid of [-1, 0x2000000, 1.5, NaN, Infinity, '', '123456', '12345678', '2000000', 'zzzzzzz', null, undefined, {}]) {
            expect(parseShortToken(invalid)).toBeNull();
            expect(formatShortToken(invalid)).toBeNull();
        }
    });
});

describe('LAN word-code codec', () => {
    test.each([
        ['http://192.168.1.42:8000', 0x0000000, 5],
        ['http://172.20.10.1:8000', 0x0abcdef, 5],
        ['http://172.16.0.1:8000', 0x1234567, 5],
        ['http://172.31.255.254:8000', 0x1ffffff, 5],
        ['http://10.0.5.9:8000', 0x055aa11, 6],
        ['http://100.64.12.34:8000', 0x0deadbe, 7],
        ['http://192.168.1.42:8888', 0x13579bd, 7],
        ['https://192.168.1.42:8443', 0x02468ac, 7],
        ['https://100.64.12.34:9443', 0x1fedcba, 8],
        ['http://192.168.1.42:80', 0x0112233, 7],
        ['https://192.168.1.42:443', 0x0445566, 7],
    ])('round-trips %s with token %p into %i words', (baseUrl, token, expectedCount) => {
        const encoded = encodeLanWordCode({ baseUrl, shortToken: token });
        expect(encoded).not.toBeNull();
        expect(encoded.words).toHaveLength(expectedCount);
        expect(encoded.code).toBe(encoded.words.join('-'));

        const encodedFromHex = encodeLanWordCode({ baseUrl, shortToken: formatShortToken(token) });
        expect(encodedFromHex).toEqual(encoded);

        const decoded = decodeLanWordCode(encoded.code);
        expect(decoded).toEqual({
            ok: true,
            baseUrl,
            shortToken: formatShortToken(token),
            words: encoded.words,
        });
    });

    test('tolerates uppercase, mixed separators, Chinese punctuation, and 4-char prefixes', () => {
        const baseUrl = 'http://192.168.1.42:8000';
        const shortToken = 0x0a1b2c3;
        const encoded = encodeLanWordCode({ baseUrl, shortToken });
        const expected = {
            ok: true,
            baseUrl,
            shortToken: formatShortToken(shortToken),
            words: encoded.words,
        };

        const variants = [
            encoded.words.join(' ').toUpperCase(),
            encoded.words.join(', '),
            `  ${encoded.words.join('，')}。  `,
            encoded.words.join('_'),
            encoded.words.join('/'),
            encoded.words.map((w) => w.slice(0, 4)).join('-'),
            encoded.words.map((w) => w.slice(0, 4).toUpperCase()).join('，'),
        ];

        for (const variant of variants) {
            expect(decodeLanWordCode(variant)).toEqual(expected);
        }
    });

    test('detects empty input, unknown words, length mismatches, swaps, mutations, and non-zero padding', () => {
        expect(decodeLanWordCode('')).toEqual({ ok: false, error: 'EMPTY' });
        expect(decodeLanWordCode('  ---，。 ')).toEqual({ ok: false, error: 'EMPTY' });
        expect(decodeLanWordCode(null)).toEqual({ ok: false, error: 'EMPTY' });

        const encoded = encodeLanWordCode({ baseUrl: 'http://192.168.1.42:8000', shortToken: 0x0123456 });
        const withUnknown = [...encoded.words];
        withUnknown[2] = 'foobar';
        expect(decodeLanWordCode(withUnknown.join(' '))).toEqual({
            ok: false,
            error: 'UNKNOWN_WORD',
            word: 'foobar',
            index: 2,
        });

        expect(decodeLanWordCode(encoded.words.slice(0, 4).join('-'))).toEqual({
            ok: false,
            error: 'INVALID_LENGTH',
        });
        expect(decodeLanWordCode([...encoded.words, 'abandon', 'ability', 'able', 'about'].join('-'))).toEqual({
            ok: false,
            error: 'INVALID_LENGTH',
        });

        const swapped = [...encoded.words];
        [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
        const swappedResult = decodeLanWordCode(swapped.join('-'));
        expect(swappedResult.ok).toBe(false);
        expect(['INVALID_CHECKSUM', 'INVALID_LENGTH']).toContain(swappedResult.error);

        const mutated = [...encoded.words];
        const originalIndex = BIP39_EN_WORDS.indexOf(mutated[0]);
        mutated[0] = BIP39_EN_WORDS[(originalIndex + 1) % BIP39_EN_WORDS.length];
        const mutatedResult = decodeLanWordCode(mutated.join('-'));
        expect(mutatedResult.ok).toBe(false);
        expect(['INVALID_CHECKSUM', 'INVALID_LENGTH']).toContain(mutatedResult.error);

        // 192.168.1.42:8000 uses 51 bits in 5 words (55 bits), so bit 51 (bit 7 of word 4) is padding.
        const padded = [...encoded.words];
        const lastIndex = BIP39_EN_WORDS.indexOf(padded[4]);
        padded[4] = BIP39_EN_WORDS[lastIndex ^ (1 << (51 - 44))];
        expect(decodeLanWordCode(padded.join('-'))).toEqual({
            ok: false,
            error: 'INVALID_CHECKSUM',
        });
    });

    test('returns null for non-IPv4 domains, unsupported schemes, and invalid tokens', () => {
        expect(encodeLanWordCode({ baseUrl: 'https://luker.example.com', shortToken: 1 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: 'http://localhost:8000', shortToken: 1 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: 'http://[::1]:8000', shortToken: 1 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: 'ftp://192.168.1.42:8000', shortToken: 1 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: 'not-a-url', shortToken: 1 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: '', shortToken: 1 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: 'http://192.168.1.42:8000', shortToken: 0x2000000 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: 'http://192.168.1.42:8000', shortToken: -1 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: 'http://192.168.1.42:8000', shortToken: 'bad' })).toBeNull();
    });

    test('returns null when baseUrl has non-origin components and allows a trailing root slash', () => {
        expect(encodeLanWordCode({ baseUrl: 'http://192.168.1.42:8000/subpath', shortToken: 1 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: 'http://user:pass@192.168.1.42:8000', shortToken: 1 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: 'http://user@192.168.1.42:8000', shortToken: 1 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: 'http://:pass@192.168.1.42:8000', shortToken: 1 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: 'http://192.168.1.42:8000?foo=bar', shortToken: 1 })).toBeNull();
        expect(encodeLanWordCode({ baseUrl: 'http://192.168.1.42:8000#frag', shortToken: 1 })).toBeNull();

        const withRootSlash = encodeLanWordCode({ baseUrl: 'http://192.168.1.42:8000/', shortToken: 1 });
        const withoutSlash = encodeLanWordCode({ baseUrl: 'http://192.168.1.42:8000', shortToken: 1 });
        expect(withRootSlash).toEqual(withoutSlash);
    });

    test('XOR-masks header and address bits so different tokens produce distinct masked words', () => {
        const baseUrl = 'http://192.168.1.42:8000';
        const nearFirst = encodeLanWordCode({ baseUrl, shortToken: 0x0000001 });
        const nearSecond = encodeLanWordCode({ baseUrl, shortToken: 0x0000002 });

        // Words 3 and 4 hold masked header/address bits; they must diverge even for adjacent tokens.
        expect(nearFirst.words[3]).not.toBe(nearSecond.words[3]);
        expect(nearFirst.words[4]).not.toBe(nearSecond.words[4]);

        const first = encodeLanWordCode({ baseUrl, shortToken: 0x01a2b3c });
        const second = encodeLanWordCode({ baseUrl, shortToken: 0x15f6e7d });

        expect(first.words).toHaveLength(5);
        expect(second.words).toHaveLength(5);
        for (let i = 0; i < first.words.length; i++) {
            expect(first.words[i]).not.toBe(second.words[i]);
        }
    });

    test('classifies word-code inputs vs links and URLs', () => {
        expect(isLikelyWordCodeInput('apple-river-cloud-tiger-lamp')).toBe(true);
        expect(isLikelyWordCodeInput('APPLE river，cloud。')).toBe(true);
        expect(isLikelyWordCodeInput('apple')).toBe(true);

        expect(isLikelyWordCodeInput('')).toBe(false);
        expect(isLikelyWordCodeInput('   ')).toBe(false);
        expect(isLikelyWordCodeInput('luker-sync://pair/v1?base=http://192.168.1.42:8000')).toBe(false);
        expect(isLikelyWordCodeInput('http://192.168.1.42:8000')).toBe(false);
        expect(isLikelyWordCodeInput('https://luker.example.com')).toBe(false);
        expect(isLikelyWordCodeInput('192.168.1.42:8000')).toBe(false);
        expect(isLikelyWordCodeInput('apple-123')).toBe(false);
        expect(isLikelyWordCodeInput(null)).toBe(false);
    });
});
