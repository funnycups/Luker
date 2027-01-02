// tests/lib/trim-tokens.test.js
import { describe, test, expect } from '@jest/globals';
import { trimToTokenLimit } from '../../public/scripts/lib/trim-tokens.js';

describe('lib/trim-tokens trimToTokenLimit', () => {
    // One token per two characters
    const TEXT = 'aabbccddee';
    const encode = (text) => text.match(/../gu);
    const decode = (tokens) => ({ text: tokens.join('') });
    const trim = (text, options) => ['start', 'end'].map(direction => trimToTokenLimit(text, { limit: 2, tokenCount: 5, direction, encode, decode, ...options }));

    test('keeps the tokens of the chosen side', () => {
        expect(trim(TEXT)).toEqual(['aabb', 'ddee']);
        expect(trim(TEXT, { limit: 4 })).toEqual(['aabbccdd', 'bbccddee']);
    });

    test.each([
        ['has no decoder', { decode: () => ({ text: '', chunks: [] }) }],
        ['fails to decode', { decode: () => ({ text: undefined }) }],
        ['returns no tokens', { encode: () => [] }],
        ['returns no token list', { encode: () => undefined }],
    ])('keeps about as much text of the same side when the tokenizer %s', (_label, tokenizer) => {
        expect(trim(TEXT, tokenizer)).toEqual(['aabb', 'ddee']);
        expect(trim(TEXT, { ...tokenizer, limit: 4 })).toEqual(['aabbccdd', 'bbccddee']);
        expect(trim(TEXT, { ...tokenizer, limit: 1, tokenCount: 50 })).toEqual(['', '']);
        expect(trim('🙂🙃😀😁😂', { ...tokenizer, limit: 1, tokenCount: 3 })).toEqual(['🙂', '😂']);
    });
});
