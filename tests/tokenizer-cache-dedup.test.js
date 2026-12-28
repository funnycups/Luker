import { describe, test, expect } from '@jest/globals';

import { getTiktokenTokenizer } from '../src/endpoints/tokenizers.js';

describe('tiktoken encoding deduplication', () => {
    test('getTiktokenTokenizer shares a single instance across models using the same BPE encoding', () => {
        const o1 = getTiktokenTokenizer('o1');
        const gpt4o = getTiktokenTokenizer('gpt-4o');
        expect(o1).toBe(gpt4o);

        const gpt4 = getTiktokenTokenizer('gpt-4');
        const gpt432k = getTiktokenTokenizer('gpt-4-32k');
        const gpt35 = getTiktokenTokenizer('gpt-3.5-turbo');
        const gpt35Old = getTiktokenTokenizer('gpt-3.5-turbo-0301');
        const instruct = getTiktokenTokenizer('gpt-3.5-turbo-instruct');
        expect(gpt4).toBe(gpt432k);
        expect(gpt4).toBe(gpt35);
        expect(gpt4).toBe(gpt35Old);
        expect(gpt4).toBe(instruct);
        expect(gpt4).not.toBe(gpt4o);

        const davinci3 = getTiktokenTokenizer('text-davinci-003');
        const cushman = getTiktokenTokenizer('code-cushman-001');
        expect(davinci3).toBe(cushman);
        expect(davinci3).not.toBe(gpt4);

        const davinci1 = getTiktokenTokenizer('text-davinci-001');
        const similarity = getTiktokenTokenizer('text-similarity-davinci-001');
        expect(davinci1).toBe(similarity);
        expect(davinci1).not.toBe(davinci3);

        expect(Array.from(o1.encode('hello world'))).toEqual(Array.from(gpt4o.encode('hello world')));
        expect(Array.from(gpt4.encode('hello world'))).toEqual(Array.from(gpt35.encode('hello world')));
    });
});
