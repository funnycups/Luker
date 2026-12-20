// SPDX-License-Identifier: AGPL-3.0-or-later
/* global BigInt */

import { BIP39_EN_WORDS, resolveBip39WordIndex } from './bip39-en.js';

export const SHORT_TOKEN_BITS = 25;
export const SHORT_TOKEN_MAX = (1 << SHORT_TOKEN_BITS) - 1;

const SHORT_TOKEN_HEX_RE = /^[0-9a-f]{7}$/i;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const WORD_CODE_SPLIT_RE = /[\s\-_,./，。]+/;
const WORD_CODE_CHARS_RE = /^[a-z\s\-_,./，。]+$/i;

const DEFAULT_PORT = 8000;
const CRC6_BITS = 6;
const CRC6_POLY = 0x03;
const CRC6_INIT = 0x3F;
const HEADER_BITS = 4;
const PORT_BITS = 16;
const WORD_BITS = 11;
const WORD_MASK = (1n << BigInt(WORD_BITS)) - 1n;
const TOKEN_MASK = BigInt(SHORT_TOKEN_MAX);
const ADDR_BITS_BY_KIND = Object.freeze([16, 20, 24, 32]);
const MIN_WORDS = Math.ceil((CRC6_BITS + SHORT_TOKEN_BITS + HEADER_BITS + ADDR_BITS_BY_KIND[0]) / WORD_BITS);
const MAX_WORDS = Math.ceil((CRC6_BITS + SHORT_TOKEN_BITS + HEADER_BITS + ADDR_BITS_BY_KIND[3] + PORT_BITS) / WORD_BITS);
const SPLITMIX_GAMMA = 0x9E3779B9;
const MASK_BITS = 52;
const MASK_BIGINT = (1n << BigInt(MASK_BITS)) - 1n;

/**
 * Parses a 25-bit short pairing token from an integer or 7-character hex string.
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseShortToken(value) {
    if (typeof value === 'number') {
        if (!Number.isInteger(value) || value < 0 || value > SHORT_TOKEN_MAX) {
            return null;
        }
        return value;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!SHORT_TOKEN_HEX_RE.test(trimmed)) {
            return null;
        }
        const parsed = Number.parseInt(trimmed, 16);
        if (parsed < 0 || parsed > SHORT_TOKEN_MAX) {
            return null;
        }
        return parsed;
    }
    return null;
}

/**
 * Formats a 25-bit short pairing token as a canonical 7-character lowercase hex string.
 * @param {number | string} value
 * @returns {string | null}
 */
export function formatShortToken(value) {
    const parsed = parseShortToken(value);
    if (parsed === null) {
        return null;
    }
    return parsed.toString(16).padStart(7, '0');
}

function splitWordCodeTokens(rawInput) {
    return rawInput
        .trim()
        .toLowerCase()
        .split(WORD_CODE_SPLIT_RE)
        .filter(Boolean);
}

function computeCrc6(payloadBits, bitCount) {
    let crc = CRC6_INIT;
    for (let i = 0; i < bitCount; i++) {
        const bit = Number((payloadBits >> BigInt(i)) & 1n);
        const msb = (crc >> 5) & 1;
        crc = ((crc << 1) & 0x3F) ^ (msb ^ bit ? CRC6_POLY : 0);
    }
    return crc;
}

function splitMix32Next(state) {
    const next = (state + SPLITMIX_GAMMA) >>> 0;
    let z = next;
    z = Math.imul(z ^ (z >>> 16), 0x85EBCA6B) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xC2B2AE35) >>> 0;
    z = (z ^ (z >>> 16)) >>> 0;
    return { state: next, value: z };
}

function deriveMaskBits(token) {
    const seed = (token ^ SPLITMIX_GAMMA) >>> 0;
    const first = splitMix32Next(seed);
    const second = splitMix32Next(first.state);
    return ((BigInt(second.value) << 32n) | BigInt(first.value)) & MASK_BIGINT;
}

function parseIpv4Octets(hostname) {
    const match = IPV4_RE.exec(hostname);
    if (!match) {
        return null;
    }
    const octets = [
        Number.parseInt(match[1], 10),
        Number.parseInt(match[2], 10),
        Number.parseInt(match[3], 10),
        Number.parseInt(match[4], 10),
    ];
    if (octets.some((octet) => octet < 0 || octet > 255)) {
        return null;
    }
    return octets;
}

function compressIpv4(octets) {
    const [a, b, c, d] = octets;
    if (a === 192 && b === 168) {
        return {
            addrKind: 0,
            addrBits: 16,
            addrPayload: BigInt((c << 8) | d),
        };
    }
    if (a === 172 && b >= 16 && b <= 31) {
        return {
            addrKind: 1,
            addrBits: 20,
            addrPayload: BigInt(((b - 16) << 16) | (c << 8) | d),
        };
    }
    if (a === 10) {
        return {
            addrKind: 2,
            addrBits: 24,
            addrPayload: BigInt((b << 16) | (c << 8) | d),
        };
    }
    const full = (BigInt(a) << 24n) | (BigInt(b) << 16n) | (BigInt(c) << 8n) | BigInt(d);
    return {
        addrKind: 3,
        addrBits: 32,
        addrPayload: full,
    };
}

function decompressIpv4(addrKind, addrPayload) {
    const val = Number(addrPayload);
    if (addrKind === 0) {
        return `192.168.${(val >>> 8) & 0xFF}.${val & 0xFF}`;
    }
    if (addrKind === 1) {
        return `172.${16 + ((val >>> 16) & 0x0F)}.${(val >>> 8) & 0xFF}.${val & 0xFF}`;
    }
    if (addrKind === 2) {
        return `10.${(val >>> 16) & 0xFF}.${(val >>> 8) & 0xFF}.${val & 0xFF}`;
    }
    return `${(val >>> 24) & 0xFF}.${(val >>> 16) & 0xFF}.${(val >>> 8) & 0xFF}.${val & 0xFF}`;
}

/**
 * Encodes an IPv4 HTTP(S) base URL and 25-bit short token into BIP-39 English pairing words.
 * Returns null when baseUrl is not an http(s) IPv4 URL or shortToken is invalid.
 * @param {{ baseUrl: string, shortToken: number | string }} params
 * @returns {{ words: string[], code: string } | null}
 */
export function encodeLanWordCode({ baseUrl, shortToken }) {
    if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
        return null;
    }
    const token = parseShortToken(shortToken);
    if (token === null) {
        return null;
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(baseUrl.trim());
    } catch {
        return null;
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return null;
    }
    if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash || parsedUrl.pathname !== '/') {
        return null;
    }
    const isHttps = parsedUrl.protocol === 'https:' ? 1 : 0;
    const octets = parseIpv4Octets(parsedUrl.hostname);
    if (!octets) {
        return null;
    }

    const port = parsedUrl.port
        ? Number.parseInt(parsedUrl.port, 10)
        : (isHttps ? 443 : 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return null;
    }

    const hasCustomPort = port === DEFAULT_PORT ? 0 : 1;
    const { addrKind, addrBits, addrPayload } = compressIpv4(octets);
    const header = (addrKind << 2) | (hasCustomPort << 1) | isHttps;

    let unmaskedSecret = BigInt(header) | (addrPayload << BigInt(HEADER_BITS));
    let secretBits = HEADER_BITS + addrBits;
    if (hasCustomPort === 1) {
        unmaskedSecret |= BigInt(port) << BigInt(secretBits);
        secretBits += PORT_BITS;
    }

    const payloadBitCount = SHORT_TOKEN_BITS + secretBits;
    const totalBits = CRC6_BITS + payloadBitCount;
    const unmaskedPayload = BigInt(token) | (unmaskedSecret << BigInt(SHORT_TOKEN_BITS));
    const crc6 = computeCrc6(unmaskedPayload, payloadBitCount);

    const secretMask = deriveMaskBits(token) & ((1n << BigInt(secretBits)) - 1n);
    const maskedSecret = unmaskedSecret ^ secretMask;
    const packed = BigInt(crc6)
        | (BigInt(token) << BigInt(CRC6_BITS))
        | (maskedSecret << BigInt(CRC6_BITS + SHORT_TOKEN_BITS));

    const wordCount = Math.ceil(totalBits / WORD_BITS);
    const words = [];
    for (let i = 0; i < wordCount; i++) {
        const index = Number((packed >> BigInt(i * WORD_BITS)) & WORD_MASK);
        words.push(BIP39_EN_WORDS[index]);
    }

    return {
        words,
        code: words.join('-'),
    };
}

/**
 * Decodes a BIP-39 English LAN pairing word code into its baseUrl, shortToken, and canonical words.
 * @param {string} rawInput
 * @returns {{ ok: true, baseUrl: string, shortToken: string, words: string[] } | { ok: false, error: 'EMPTY' | 'UNKNOWN_WORD' | 'INVALID_LENGTH' | 'INVALID_CHECKSUM', word?: string, index?: number }}
 */
export function decodeLanWordCode(rawInput) {
    if (typeof rawInput !== 'string') {
        return { ok: false, error: 'EMPTY' };
    }
    const tokens = splitWordCodeTokens(rawInput);
    if (tokens.length === 0) {
        return { ok: false, error: 'EMPTY' };
    }

    const indices = [];
    for (let i = 0; i < tokens.length; i++) {
        const word = tokens[i];
        const wordIndex = resolveBip39WordIndex(word);
        if (wordIndex === -1) {
            return {
                ok: false,
                error: 'UNKNOWN_WORD',
                word,
                index: i,
            };
        }
        indices.push(wordIndex);
    }

    if (indices.length < MIN_WORDS || indices.length > MAX_WORDS) {
        return { ok: false, error: 'INVALID_LENGTH' };
    }

    let packed = 0n;
    for (let i = 0; i < indices.length; i++) {
        packed |= BigInt(indices[i]) << BigInt(i * WORD_BITS);
    }

    const crc6 = Number(packed & 0x3Fn);
    const token = Number((packed >> BigInt(CRC6_BITS)) & TOKEN_MASK);
    const mask = deriveMaskBits(token);

    const secretShift = BigInt(CRC6_BITS + SHORT_TOKEN_BITS);
    const maskedHeader = Number((packed >> secretShift) & 0xFn);
    const header = maskedHeader ^ Number(mask & 0xFn);

    const isHttps = header & 1;
    const hasCustomPort = (header >> 1) & 1;
    const addrKind = (header >> 2) & 3;
    const addrBits = ADDR_BITS_BY_KIND[addrKind];
    const secretBits = HEADER_BITS + addrBits + (hasCustomPort ? PORT_BITS : 0);
    const payloadBitCount = SHORT_TOKEN_BITS + secretBits;
    const totalBits = CRC6_BITS + payloadBitCount;
    const expectedWords = Math.ceil(totalBits / WORD_BITS);

    if (indices.length !== expectedWords) {
        return { ok: false, error: 'INVALID_LENGTH' };
    }

    if ((packed >> BigInt(totalBits)) !== 0n) {
        return { ok: false, error: 'INVALID_CHECKSUM' };
    }

    const secretWidthMask = (1n << BigInt(secretBits)) - 1n;
    const maskedSecret = (packed >> secretShift) & secretWidthMask;
    const unmaskedSecret = maskedSecret ^ (mask & secretWidthMask);
    const unmaskedPayload = BigInt(token) | (unmaskedSecret << BigInt(SHORT_TOKEN_BITS));

    const addrMask = (1n << BigInt(addrBits)) - 1n;
    const addrPayload = (unmaskedSecret >> BigInt(HEADER_BITS)) & addrMask;
    const port = hasCustomPort === 1
        ? Number((unmaskedSecret >> BigInt(HEADER_BITS + addrBits)) & 0xFFFFn)
        : DEFAULT_PORT;

    if (port === 0) {
        return { ok: false, error: 'INVALID_CHECKSUM' };
    }

    if (computeCrc6(unmaskedPayload, payloadBitCount) !== crc6) {
        return { ok: false, error: 'INVALID_CHECKSUM' };
    }

    const scheme = isHttps === 1 ? 'https' : 'http';
    const ip = decompressIpv4(addrKind, addrPayload);
    const words = indices.map((wordIndex) => BIP39_EN_WORDS[wordIndex]);

    return {
        ok: true,
        baseUrl: `${scheme}://${ip}:${port}`,
        shortToken: formatShortToken(token),
        words,
    };
}

/**
 * Lightweight classifier distinguishing word-code input from pairing links or URLs.
 * @param {string} rawInput
 * @returns {boolean}
 */
export function isLikelyWordCodeInput(rawInput) {
    if (typeof rawInput !== 'string') {
        return false;
    }
    const trimmed = rawInput.trim();
    if (!trimmed || trimmed.includes('://') || trimmed.includes(':')) {
        return false;
    }
    if (!WORD_CODE_CHARS_RE.test(trimmed)) {
        return false;
    }
    return splitWordCodeTokens(trimmed).length > 0;
}
