// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared client/server key codec for character-bound preset state sidecars.
 *
 * Keys are stored in `preset_states` (and on disk as `<key>.state.<ns>.json`)
 * under the preset repository. They must satisfy every storage boundary rule:
 *   - Survive `sanitize-filename` byte-for-byte (no `:`, `/`, `\`, `?`, etc.)
 *   - Fit inside MySQL/Postgres `VARCHAR(128)` PK width (always 112 ASCII bytes)
 *   - Remain case-folding safe on macOS/Windows filesystems (all lowercase ASCII)
 *   - Support avatar-prefix enumeration and atomic avatar-prefix rewrite on rename
 *
 * Format: `__lc__.<base32(sha256(avatar))>.<base32(sha256(presetName))>`
 * Each digest is 256 bits encoded in RFC 4648 lowercase base32 (52 chars),
 * giving `7 + 52 + 1 + 52 = 112` bytes regardless of avatar or preset name length.
 */

export const BOUND_PRESET_STATE_KEY_PREFIX = '__lc__.';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const BOUND_PRESET_STATE_KEY_RE = /^__lc__\.[a-z2-7]{52}\.[a-z2-7]{52}$/;

const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf8(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
        let code = str.charCodeAt(i);
        if (code < 0x80) {
            out.push(code);
        } else if (code < 0x800) {
            out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
            const low = str.charCodeAt(i + 1);
            if (low >= 0xdc00 && low <= 0xdfff) {
                i++;
                code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
                out.push(
                    0xf0 | (code >> 18),
                    0x80 | ((code >> 12) & 0x3f),
                    0x80 | ((code >> 6) & 0x3f),
                    0x80 | (code & 0x3f),
                );
                continue;
            }
            out.push(0xef, 0xbf, 0xbd);
        } else if (code >= 0xd800 && code <= 0xdfff) {
            out.push(0xef, 0xbf, 0xbd);
        } else {
            out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
        }
    }
    return Uint8Array.from(out);
}

function rotr(value, shift) {
    return (value >>> shift) | (value << (32 - shift));
}

function sha256Bytes(input) {
    const bytes = encodeUtf8(input);
    const bitLen = bytes.length * 8;
    const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLen);
    padded.set(bytes);
    padded[bytes.length] = 0x80;

    const view = new DataView(padded.buffer);
    const highBits = Math.floor(bitLen / 0x100000000);
    const lowBits = bitLen >>> 0;
    view.setUint32(paddedLen - 8, highBits, false);
    view.setUint32(paddedLen - 4, lowBits, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;

    const w = new Uint32Array(64);

    for (let offset = 0; offset < paddedLen; offset += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = view.getUint32(offset + i * 4, false);
        }
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }

        let a = h0;
        let b = h1;
        let c = h2;
        let d = h3;
        let e = h4;
        let f = h5;
        let g = h6;
        let h = h7;

        for (let i = 0; i < 64; i++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ ((~e) & g);
            const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;

            h = g;
            g = f;
            f = e;
            e = (d + temp1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temp1 + temp2) >>> 0;
        }

        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
        h5 = (h5 + f) >>> 0;
        h6 = (h6 + g) >>> 0;
        h7 = (h7 + h) >>> 0;
    }

    const digest = new Uint8Array(32);
    const outView = new DataView(digest.buffer);
    outView.setUint32(0, h0, false);
    outView.setUint32(4, h1, false);
    outView.setUint32(8, h2, false);
    outView.setUint32(12, h3, false);
    outView.setUint32(16, h4, false);
    outView.setUint32(20, h5, false);
    outView.setUint32(24, h6, false);
    outView.setUint32(28, h7, false);
    return digest;
}

function encodeBase32Lower(bytes) {
    let bits = 0;
    let value = 0;
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
        value = (value << 8) | bytes[i];
        bits += 8;
        while (bits >= 5) {
            out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) {
        out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    }
    return out;
}

function hashSegment(raw) {
    return encodeBase32Lower(sha256Bytes(String(raw)));
}

/**
 * Returns the prefix shared by all bound-preset state keys owned by `avatar`.
 * @param {string} avatar
 * @returns {string}
 */
export function getBoundPresetStateKeyPrefix(avatar) {
    const trimmed = String(avatar ?? '').trim();
    if (!trimmed) {
        throw new Error('getBoundPresetStateKeyPrefix: non-empty avatar is required');
    }
    return `${BOUND_PRESET_STATE_KEY_PREFIX}${hashSegment(trimmed)}.`;
}

/**
 * Encodes a `{ avatar, presetName }` pair into a storage-safe preset state key.
 * @param {string} avatar
 * @param {string} presetName
 * @returns {string}
 */
export function encodeBoundPresetStateKey(avatar, presetName) {
    const trimmedName = String(presetName ?? '').trim();
    if (!trimmedName) {
        throw new Error('encodeBoundPresetStateKey: non-empty presetName is required');
    }
    return `${getBoundPresetStateKeyPrefix(avatar)}${hashSegment(trimmedName)}`;
}

/**
 * Returns true if `key` matches the structured character-bound preset state key format.
 * @param {unknown} key
 * @returns {boolean}
 */
export function isBoundPresetStateKey(key) {
    return typeof key === 'string' && BOUND_PRESET_STATE_KEY_RE.test(key);
}

/**
 * Returns true if `key` is a structured bound preset state key owned by `avatar`.
 * @param {unknown} key
 * @param {string} avatar
 * @returns {boolean}
 */
export function isBoundPresetStateKeyForAvatar(key, avatar) {
    const trimmed = String(avatar ?? '').trim();
    if (!trimmed || !isBoundPresetStateKey(key)) {
        return false;
    }
    return key.startsWith(getBoundPresetStateKeyPrefix(trimmed));
}

/**
 * Rewrites the avatar segment of a bound preset state key while preserving the
 * preset-name segment unchanged. Returns `null` if `key` does not belong to `oldAvatar`.
 * @param {string} key
 * @param {string} oldAvatar
 * @param {string} newAvatar
 * @returns {string | null}
 */
export function rewriteBoundPresetStateKeyAvatar(key, oldAvatar, newAvatar) {
    const oldPrefix = getBoundPresetStateKeyPrefix(oldAvatar);
    if (!isBoundPresetStateKey(key) || !key.startsWith(oldPrefix)) {
        return null;
    }
    const newPrefix = getBoundPresetStateKeyPrefix(newAvatar);
    return `${newPrefix}${key.slice(oldPrefix.length)}`;
}
