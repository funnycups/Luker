import { describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import legacyExtract from 'png-chunks-extract';
import encode from '../src/png/encode.js';
import extract, { hasPngSignature, isValidPngBuffer } from '../src/png/extract.js';
import { read, stripCharacterMetadata, write, writeWithMetadata } from '../src/character-card-parser.js';

const seedPath = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const seedPng = fs.readFileSync(seedPath);

describe('PNG chunk extract, encode, and card metadata I/O', () => {
    test('extract and encode match legacy extractor byte-for-byte on real PNG', () => {
        const fastChunks = extract(seedPng);
        const legacyChunks = legacyExtract(seedPng);

        expect(fastChunks.map(c => c.name)).toEqual(legacyChunks.map(c => c.name));
        for (let i = 0; i < legacyChunks.length; i++) {
            expect(Buffer.from(fastChunks[i].data).equals(Buffer.from(legacyChunks[i].data))).toBe(true);
        }

        const reencoded = encode(fastChunks);
        expect(Buffer.isBuffer(reencoded) || reencoded instanceof Uint8Array).toBe(true);
        expect(Buffer.from(reencoded).equals(seedPng)).toBe(true);
    });

    test('extract rejects malformed signatures, missing IHDR, bad CRCs, truncation, and missing IEND', () => {
        expect(() => extract(Buffer.from('not-a-png'))).toThrow(/Invalid \.png file header/);

        const noIhdr = encode([{ name: 'tEXt', data: Buffer.from('k\0v', 'latin1') }, { name: 'IEND', data: new Uint8Array(0) }]);
        expect(() => extract(noIhdr)).toThrow(/IHDR header missing/);

        const badCrc = Buffer.from(seedPng);
        badCrc[16] ^= 0xff; // Flip a byte inside IHDR data
        expect(() => extract(badCrc)).toThrow(/CRC values for IHDR/);

        const truncated = seedPng.subarray(0, 20);
        expect(() => extract(truncated)).toThrow(/ended prematurely/);

        const withoutIend = encode(extract(seedPng).filter(c => c.name !== 'IEND'));
        expect(() => extract(withoutIend)).toThrow(/no IEND header/);
    });

    test('hasPngSignature and isValidPngBuffer validate real PNGs and reject corrupt or IDAT-less buffers', () => {
        expect(hasPngSignature(seedPng)).toBe(true);
        expect(isValidPngBuffer(seedPng)).toBe(true);

        expect(hasPngSignature(Buffer.from('JPEG-data'))).toBe(false);
        expect(isValidPngBuffer(Buffer.from('JPEG-data'))).toBe(false);

        const badCrc = Buffer.from(seedPng);
        badCrc[16] ^= 0x01;
        expect(hasPngSignature(badCrc)).toBe(true);
        expect(isValidPngBuffer(badCrc)).toBe(false);

        const ihdrOnly = encode([
            extract(seedPng)[0],
            { name: 'IEND', data: new Uint8Array(0) },
        ]);
        expect(isValidPngBuffer(ihdrOnly)).toBe(false);
    });

    test('writeWithMetadata writes chara and ccv3 without reparsing parsedData and returns canonical preferredData', () => {
        const card = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Seraphina',
                description: 'A test card with Unicode 漢字 and emoji 🙂',
                extensions: { custom: { values: [1, 2, 3] } },
            },
        };
        const payload = JSON.stringify(card);
        const parseSpy = jest.spyOn(JSON, 'parse');
        try {
            const { buffer, preferredData } = writeWithMetadata(seedPng, payload, { parsedData: card });
            expect(parseSpy).toHaveBeenCalledTimes(0);
            expect(card.spec).toBe('chara_card_v2');
            expect(card.spec_version).toBe('2.0');
            expect(preferredData).toBe(read(buffer));
            expect(write(seedPng, payload).equals(buffer)).toBe(true);

            const stripped = stripCharacterMetadata(buffer);
            expect(() => read(stripped)).toThrow(/No PNG metadata/);
        } finally {
            parseSpy.mockRestore();
        }
    });

    test('writeWithMetadata falls back to chara payload when data is not a JSON object', () => {
        const { buffer, preferredData } = writeWithMetadata(seedPng, 'plain-text-payload');
        expect(preferredData).toBe('plain-text-payload');
        expect(read(buffer)).toBe('plain-text-payload');
    });
});
