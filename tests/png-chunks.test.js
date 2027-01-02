import { describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import legacyExtract from 'png-chunks-extract';
import PNGtext from 'png-chunk-text';
import encode from '../src/png/encode.js';
import extract, { hasPngSignature, isValidPngBuffer } from '../src/png/extract.js';
import {
    PNG_NO_METADATA_ERROR_CODE,
    isNoPngMetadataError,
    projectCharacterCardToV2,
    projectCharacterCardToV3,
    read,
    stripCharacterMetadata,
    write,
    writeWithMetadata,
} from '../src/character-card-parser.js';
import { TavernCardValidator } from '../src/validator/TavernCardValidator.js';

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

    function readCardTextChunks(pngBuffer) {
        return new Map(
            extract(pngBuffer)
                .filter(c => c.name === 'tEXt')
                .map(c => PNGtext.decode(c.data))
                .filter(t => t.keyword === 'chara' || t.keyword === 'ccv3')
                .map(t => [t.keyword, JSON.parse(Buffer.from(t.text, 'base64').toString('utf8'))]),
        );
    }

    test('writeWithMetadata defaults to single ccv3 chunk without reparsing parsedData and returns canonical preferredData', () => {
        const card = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            create_date: '2026-12-25T00:00:00.000Z',
            data: {
                name: 'Seraphina',
                description: 'A test card with Unicode 漢字 and emoji 🙂',
                nickname: 'Sera',
                group_only_greetings: ['Hello group'],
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

            const cardChunks = readCardTextChunks(buffer);
            expect([...cardChunks.keys()]).toEqual(['ccv3']);
            expect(cardChunks.get('ccv3')).toMatchObject({
                spec: 'chara_card_v3',
                spec_version: '3.0',
                create_date: '2026-12-25T00:00:00.000Z',
                data: {
                    name: 'Seraphina',
                    nickname: 'Sera',
                    group_only_greetings: ['Hello group'],
                    extensions: { custom: { values: [1, 2, 3] } },
                },
            });

            const stripped = stripCharacterMetadata(buffer);
            let strippedError;
            try {
                read(stripped);
            } catch (error) {
                strippedError = error;
            }
            expect(strippedError).toBeDefined();
            expect(strippedError.message).toBe('No PNG metadata.');
            expect(strippedError.code).toBe(PNG_NO_METADATA_ERROR_CODE);
            expect(isNoPngMetadataError(strippedError)).toBe(true);

            const nonCardTextChunks = extract(stripped);
            nonCardTextChunks.splice(-1, 0, PNGtext.encode('Comment', 'plain png comment'));
            const nonCardTextPng = Buffer.from(encode(nonCardTextChunks));
            let nonCardTextError;
            try {
                read(nonCardTextPng);
            } catch (error) {
                nonCardTextError = error;
            }
            expect(nonCardTextError).toBeDefined();
            expect(nonCardTextError.message).toBe('No PNG metadata.');
            expect(nonCardTextError.code).toBe(PNG_NO_METADATA_ERROR_CODE);
            expect(isNoPngMetadataError(nonCardTextError)).toBe(true);
        } finally {
            parseSpy.mockRestore();
        }
    });

    test('writeWithMetadata supports v3-compat dual-chunk and strict allowlisted v2 single-chunk modes', () => {
        const card = {
            spec: 'chara_card_v3',
            spec_version: '3.0',
            avatar: 'none',
            create_date: '2026-12-25T00:00:00.000Z',
            data: {
                name: 'Seraphina',
                description: 'A guardian.',
                personality: 'Calm',
                scenario: 'Tower',
                first_mes: 'Welcome.',
                mes_example: '<START>',
                creator_notes: 'Notes',
                system_prompt: 'System',
                post_history_instructions: 'Post',
                alternate_greetings: ['Hi'],
                tags: ['fantasy'],
                creator: 'Author',
                character_version: '1.2',
                extensions: { world: 'Glade', luker: { flag: true } },
                character_book: { name: 'Glade', entries: [], extensions: {} },
                // CCv3 & future fields that must be stripped in V2 projection
                assets: [{ type: 'icon', uri: 'ccdefault:', name: 'main', ext: 'png' }],
                nickname: 'Sera',
                group_only_greetings: ['Group hi'],
                creator_notes_multilingual: { en: 'Notes', zh: '备注' },
                source: ['https://example.invalid/card'],
                creation_date: 1700000000,
                modification_date: 1700000100,
                localizations: { zh: { name: '塞拉菲娜' } },
            },
        };
        const payload = JSON.stringify(card);

        const v3Only = writeWithMetadata(seedPng, payload, { parsedData: card, mode: 'v3' });
        const compat = writeWithMetadata(seedPng, payload, { parsedData: card, mode: 'v3-compat' });
        const v2Only = writeWithMetadata(seedPng, payload, { parsedData: card, mode: 'v2' });

        expect(v3Only.buffer.length).toBeLessThan(compat.buffer.length);
        expect(v2Only.buffer.length).toBeLessThan(compat.buffer.length);

        const compatChunks = readCardTextChunks(compat.buffer);
        expect([...compatChunks.keys()].sort()).toEqual(['ccv3', 'chara']);
        expect(compat.preferredData).toBe(read(compat.buffer));
        expect(JSON.parse(compat.preferredData).data.nickname).toBe('Sera');
        expect(new TavernCardValidator(compatChunks.get('chara')).validateV2()).toBe(true);
        expect(compatChunks.get('chara')).toEqual(projectCharacterCardToV2(card));

        const v2Chunks = readCardTextChunks(v2Only.buffer);
        expect([...v2Chunks.keys()]).toEqual(['chara']);
        const v2Card = v2Chunks.get('chara');
        expect(v2Only.preferredData).toBe(read(v2Only.buffer));
        expect(new TavernCardValidator(v2Card).validateV2()).toBe(true);
        expect(Object.keys(v2Card)).toEqual(['spec', 'spec_version', 'data']);
        expect(v2Card.data.extensions).toEqual({ world: 'Glade', luker: { flag: true } });
        expect(v2Card.data.character_book).toEqual({ name: 'Glade', entries: [], extensions: {} });
        expect(v2Card.data.assets).toBeUndefined();
        expect(v2Card.data.nickname).toBeUndefined();
        expect(v2Card.data.group_only_greetings).toBeUndefined();
        expect(v2Card.data.creator_notes_multilingual).toBeUndefined();
        expect(v2Card.data.source).toBeUndefined();
        expect(v2Card.data.creation_date).toBeUndefined();
        expect(v2Card.data.modification_date).toBeUndefined();
        expect(v2Card.data.localizations).toBeUndefined();

        expect(projectCharacterCardToV3(card).spec).toBe('chara_card_v3');
    });

    test('writeWithMetadata rejects non-object payloads and unsupported modes', () => {
        const validPayload = JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'A' } });
        expect(() => writeWithMetadata(seedPng, 'plain-text-payload')).toThrow(TypeError);
        expect(() => writeWithMetadata(seedPng, '[]')).toThrow(TypeError);
        expect(() => writeWithMetadata(seedPng, validPayload, { parsedData: [] })).toThrow(TypeError);
        expect(() => writeWithMetadata(seedPng, validPayload, { mode: 'v1' })).toThrow(RangeError);
    });
});
