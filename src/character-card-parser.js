import fs from 'node:fs';
import { Buffer } from 'node:buffer';
import zlib from 'node:zlib';

import { getNativeImageEngine } from './native/image.js';
import encode from './png/encode.js';
import extract from './png/extract.js';

// downstream-limit(storage): 64 MiB cap on inflated character card text chunk prevents compressed zTXt/iTXt bombs from exhausting process memory while accommodating multi-MB embedded-lorebook cards.
const MAX_CARD_TEXT_INFLATE_BYTES = 64 * 1024 * 1024;

function isPngTextChunkName(name) {
    return name === 'tEXt' || name === 'zTXt' || name === 'iTXt';
}

/**
 * Keyword of a tEXt chunk payload without materializing its text.
 *
 * A tEXt payload is `keyword\0text`, and the text can be a multi-megabyte
 * base64 copy of the card JSON, so only the keyword slice is decoded here.
 *
 * @param {Uint8Array} payload Raw tEXt chunk payload
 * @returns {string}
 */
function readTextChunkKeyword(payload) {
    const separator = payload.indexOf(0);
    if (separator < 0) {
        return '';
    }
    return Buffer.from(payload.buffer, payload.byteOffset, separator).toString('latin1');
}

/**
 * Decodes a tEXt chunk payload into its keyword and text in one pass.
 *
 * The upstream decoder appends the payload one character at a time, which
 * allocates a string per byte plus a cons cell per join. Card JSON is stored
 * as a base64 tEXt payload, so a card carrying a large lorebook turned a few
 * megabytes of metadata into hundreds of megabytes of garbage on every read.
 * Slicing the payload and decoding it as latin1 keeps the cost linear in the
 * payload size.
 *
 * @param {Uint8Array} payload Raw tEXt chunk payload
 * @returns {{keyword: string, text: string}}
 */
function decodeTextChunk(payload) {
    const separator = payload.indexOf(0);
    if (separator < 0) {
        throw new Error('Invalid tEXt chunk: missing keyword separator');
    }
    if (payload.indexOf(0, separator + 1) >= 0) {
        throw new Error('Invalid NULL character found. 0x00 character is not permitted in tEXt content');
    }

    const keyword = Buffer.from(payload.buffer, payload.byteOffset, separator).toString('latin1');
    const text = Buffer.from(payload.buffer, payload.byteOffset + separator + 1, payload.length - separator - 1).toString('latin1');
    return { keyword, text };
}

function decodeAnyTextChunk(name, payload) {
    if (name === 'tEXt') {
        return decodeTextChunk(payload);
    }
    const separator = payload.indexOf(0);
    if (separator < 0) {
        throw new Error(`Invalid ${name} chunk: missing keyword separator`);
    }
    const keyword = Buffer.from(payload.buffer, payload.byteOffset, separator).toString('latin1');
    if (name === 'zTXt') {
        if (separator + 2 > payload.length || payload[separator + 1] !== 0) {
            throw new Error('Invalid zTXt compression header');
        }
        const inflated = zlib.inflateSync(
            Buffer.from(payload.buffer, payload.byteOffset + separator + 2, payload.length - separator - 2),
            { maxOutputLength: MAX_CARD_TEXT_INFLATE_BYTES },
        );
        if (inflated.indexOf(0) >= 0) {
            throw new Error('Invalid NULL character found. 0x00 character is not permitted in text content');
        }
        return { keyword, text: inflated.toString('latin1') };
    }
    if (separator + 5 > payload.length) {
        throw new Error('Truncated iTXt chunk header');
    }
    const compFlag = payload[separator + 1];
    const compMethod = payload[separator + 2];
    if (compFlag > 1 || (compFlag === 1 && compMethod !== 0)) {
        throw new Error('Invalid iTXt compression header');
    }
    const langEnd = payload.indexOf(0, separator + 3);
    if (langEnd < 0) {
        throw new Error('Invalid iTXt chunk: unterminated language tag');
    }
    const transEnd = payload.indexOf(0, langEnd + 1);
    if (transEnd < 0) {
        throw new Error('Invalid iTXt chunk: unterminated translated keyword');
    }
    const rawSlice = Buffer.from(payload.buffer, payload.byteOffset + transEnd + 1, payload.length - transEnd - 1);
    const textBytes = compFlag === 1
        ? zlib.inflateSync(rawSlice, { maxOutputLength: MAX_CARD_TEXT_INFLATE_BYTES })
        : rawSlice;
    if (textBytes.indexOf(0) >= 0) {
        throw new Error('Invalid NULL character found. 0x00 character is not permitted in text content');
    }
    return { keyword, text: textBytes.toString('latin1') };
}

/**
 * Encodes a Latin-1 PNG `tEXt` chunk (`keyword\0content`) for base64 card payloads
 * without per-byte JS validation loops or multi-megabyte regex scans.
 *
 * @param {string} keyword ASCII chunk keyword (< 80 bytes, no NUL)
 * @param {string} base64Content Base64-encoded ASCII string
 * @returns {{ name: 'tEXt', data: Buffer }}
 */
function encodeBase64TextChunk(keyword, base64Content) {
    const keywordLen = keyword.length;
    const contentLen = base64Content.length;
    const payload = Buffer.allocUnsafe(keywordLen + 1 + contentLen);
    payload.write(keyword, 0, keywordLen, 'latin1');
    payload[keywordLen] = 0;
    if (contentLen > 0) {
        payload.write(base64Content, keywordLen + 1, contentLen, 'latin1');
    }
    return { name: 'tEXt', data: payload };
}

/**
 * Closed set of CCv2 `data` fields defined by Character Card Spec V2.
 * Application-specific metadata belongs under `data.extensions`.
 */
export const CCV2_DATA_FIELDS = Object.freeze([
    'name',
    'description',
    'personality',
    'scenario',
    'first_mes',
    'mes_example',
    'creator_notes',
    'system_prompt',
    'post_history_instructions',
    'alternate_greetings',
    'tags',
    'creator',
    'character_version',
    'extensions',
    'character_book',
]);

const CCV2_STRING_DATA_FIELDS = Object.freeze([
    'name',
    'description',
    'personality',
    'scenario',
    'first_mes',
    'mes_example',
    'creator_notes',
    'system_prompt',
    'post_history_instructions',
    'creator',
    'character_version',
]);

const CCV2_ARRAY_DATA_FIELDS = Object.freeze([
    'alternate_greetings',
    'tags',
]);

export const CARD_WRITE_MODES = Object.freeze(['v3', 'v3-compat', 'v2']);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Projects a character card object to a strict CCv2 envelope using the closed
 * CCv2 `data` field allowlist while preserving `data.extensions` and optional
 * `data.character_book`.
 *
 * @param {object} card Character card object
 * @returns {{ spec: 'chara_card_v2', spec_version: '2.0', data: Record<string, any> }}
 */
export function projectCharacterCardToV2(card) {
    if (!isPlainObject(card)) {
        throw new TypeError('Character card must be a plain object.');
    }

    const sourceData = isPlainObject(card.data) ? card.data : {};
    const v2Data = {};

    for (const field of CCV2_STRING_DATA_FIELDS) {
        const value = sourceData[field];
        v2Data[field] = typeof value === 'string' ? value : '';
    }

    for (const field of CCV2_ARRAY_DATA_FIELDS) {
        const value = sourceData[field];
        v2Data[field] = Array.isArray(value) ? [...value] : [];
    }

    v2Data.extensions = isPlainObject(sourceData.extensions) ? { ...sourceData.extensions } : {};

    if (sourceData.character_book !== undefined) {
        v2Data.character_book = sourceData.character_book;
    }

    return {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: v2Data,
    };
}

/**
 * Projects a character card object to a CCv3 envelope without mutating the input.
 *
 * @param {object} card Character card object
 * @returns {Record<string, any>}
 */
export function projectCharacterCardToV3(card) {
    if (!isPlainObject(card)) {
        throw new TypeError('Character card must be a plain object.');
    }

    return {
        ...card,
        spec: 'chara_card_v3',
        spec_version: '3.0',
    };
}

/**
 * Writes Character metadata to a PNG buffer and returns both the encoded PNG
 * and the canonical payload that `read(buffer)` will return.
 *
 * Modes:
 * - `'v3'` (default): writes only the `ccv3` chunk with a CCv3 envelope.
 * - `'v3-compat'`: writes a V2-allowlisted `chara` chunk plus the full `ccv3` chunk.
 * - `'v2'`: writes only the `chara` chunk with a V2-allowlisted CCv2 envelope.
 *
 * @param {Buffer} image PNG image buffer
 * @param {string} data Character data JSON string to write
 * @param {object} [options]
 * @param {object} [options.parsedData] Optional pre-parsed object matching `data` to avoid reparsing
 * @param {'v3'|'v3-compat'|'v2'} [options.mode='v3'] PNG metadata write mode
 * @returns {{ buffer: Buffer, preferredData: string }}
 */
export const writeWithMetadata = (image, data, { parsedData, mode = 'v3' } = {}) => {
    if (!CARD_WRITE_MODES.includes(mode)) {
        throw new RangeError(`Unsupported character card write mode: ${String(mode)}`);
    }

    let cardObject;
    if (parsedData !== undefined) {
        if (!isPlainObject(parsedData)) {
            throw new TypeError('Card metadata must be a plain object.');
        }
        cardObject = parsedData;
    } else {
        let parsed;
        try {
            parsed = JSON.parse(data);
        } catch (error) {
            throw new TypeError(`Card metadata must be valid JSON: ${error.message}`);
        }
        if (!isPlainObject(parsed)) {
            throw new TypeError('Card metadata must be a JSON object.');
        }
        cardObject = parsed;
    }

    const nativeImage = getNativeImageEngine();
    if (nativeImage) {
        const textChunks = [];
        let preferredData;
        if (mode === 'v2' || mode === 'v3-compat') {
            const v2Json = JSON.stringify(projectCharacterCardToV2(cardObject));
            textChunks.push({ keyword: 'chara', data: v2Json });
            preferredData = v2Json;
        }
        if (mode === 'v3' || mode === 'v3-compat') {
            const v3Json = JSON.stringify(projectCharacterCardToV3(cardObject));
            textChunks.push({ keyword: 'ccv3', data: v3Json });
            preferredData = v3Json;
        }
        return {
            buffer: nativeImage.writeCardPng(image, textChunks),
            preferredData,
        };
    }

    const chunks = extract(image).filter((chunk) => {
        if (!isPngTextChunkName(chunk.name)) {
            return true;
        }
        const keyword = readTextChunkKeyword(chunk.data).toLowerCase();
        return keyword !== 'chara' && keyword !== 'ccv3';
    });

    let preferredData;
    if (mode === 'v2' || mode === 'v3-compat') {
        const v2Json = JSON.stringify(projectCharacterCardToV2(cardObject));
        const base64V2 = Buffer.from(v2Json, 'utf8').toString('base64');
        chunks.splice(-1, 0, encodeBase64TextChunk('chara', base64V2));
        preferredData = v2Json;
    }

    if (mode === 'v3' || mode === 'v3-compat') {
        const v3Json = JSON.stringify(projectCharacterCardToV3(cardObject));
        const base64V3 = Buffer.from(v3Json, 'utf8').toString('base64');
        chunks.splice(-1, 0, encodeBase64TextChunk('ccv3', base64V3));
        preferredData = v3Json;
    }

    return {
        buffer: encode(chunks),
        preferredData,
    };
};

/**
 * Writes Character metadata to a PNG image buffer.
 * @param {Buffer} image PNG image buffer
 * @param {string} data Character data to write
 * @param {object} [options] Optional write options forwarded to `writeWithMetadata`
 * @returns {Buffer} PNG image buffer with metadata
 */
export const write = (image, data, options) => writeWithMetadata(image, data, options).buffer;

export const PNG_NO_METADATA_ERROR_CODE = 'PNG_NO_METADATA';

function createNoPngMetadataError() {
    const error = new Error('No PNG metadata.');
    error.code = PNG_NO_METADATA_ERROR_CODE;
    return error;
}

/**
 * Whether an error indicates a structurally valid PNG that contains no
 * character card metadata chunks (`chara` / `ccv3`).
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isNoPngMetadataError(error) {
    return error !== null && typeof error === 'object' && error.code === PNG_NO_METADATA_ERROR_CODE;
}

/**
 * Reads Character metadata from a PNG image buffer.
 * Supports both V2 (chara) and V3 (ccv3). V3 (ccv3) takes precedence.
 * @param {Buffer} image PNG image buffer
 * @returns {string} Character data
 */
export const read = (image) => {
    const nativeImage = getNativeImageEngine();
    if (nativeImage) {
        return nativeImage.readCardChunks(image).data;
    }

    const chunks = extract(image);

    const textChunks = chunks.filter((chunk) => isPngTextChunkName(chunk.name));

    if (textChunks.length === 0) {
        console.error('PNG metadata does not contain any text chunks.');
        throw createNoPngMetadataError();
    }

    const findChunk = (keyword) => textChunks.find((chunk) => readTextChunkKeyword(chunk.data).toLowerCase() === keyword);
    const dataChunk = findChunk('ccv3') ?? findChunk('chara');

    if (dataChunk) {
        return Buffer.from(decodeAnyTextChunk(dataChunk.name, dataChunk.data).text, 'base64').toString('utf8');
    }

    console.error('PNG metadata does not contain any character data.');
    throw createNoPngMetadataError();
};

/**
 * Copies a PNG while dropping character-card text chunks. Used for display
 * derivatives that must not carry the embedded card payload.
 * @param {Buffer} image PNG image buffer
 * @returns {Buffer} PNG buffer without chara/ccv3 metadata
 */
export const stripCharacterMetadata = (image) => {
    const nativeImage = getNativeImageEngine();
    if (nativeImage) {
        return nativeImage.stripCardMetadata(image);
    }

    const chunks = extract(image).filter((chunk) => {
        if (!isPngTextChunkName(chunk.name)) {
            return true;
        }
        const keyword = readTextChunkKeyword(chunk.data).toLowerCase();
        return keyword !== 'chara' && keyword !== 'ccv3';
    });
    return encode(chunks);
};

/**
 * Parses a card image and returns the character metadata.
 * @param {string} cardUrl Path to the card image
 * @param {string} format File format
 * @returns {Promise<string>} Character data
 */
export const parse = async (cardUrl, format) => {
    let fileFormat = format === undefined ? 'png' : format;

    switch (fileFormat) {
        case 'png': {
            const buffer = fs.readFileSync(cardUrl);
            return read(buffer);
        }
    }

    throw new Error('Unsupported format');
};

