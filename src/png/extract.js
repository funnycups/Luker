import { Buffer } from 'node:buffer';
import { crc32 } from 'node:zlib';

const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

/**
 * Checks whether a buffer starts with the 8-byte PNG signature.
 * @param {Uint8Array | Buffer | ArrayLike<number> | null | undefined} data
 * @returns {boolean}
 */
export function hasPngSignature(data) {
    if (!data || data.length < 8) {
        return false;
    }
    for (let i = 0; i < 8; i++) {
        if (data[i] !== PNG_SIGNATURE[i]) {
            return false;
        }
    }
    return true;
}

/**
 * Extracts PNG chunks with zero-copy `subarray` slices and native `zlib.crc32` verification.
 * Callers must treat returned `chunk.data` views as read-only.
 *
 * @param {Uint8Array | Buffer} data Raw PNG bytes
 * @returns {Array<{ name: string; data: Uint8Array }>}
 */
export default function extract(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const len = bytes.length;

    if (len < 8 || !hasPngSignature(bytes)) {
        throw new Error('Invalid .png file header');
    }

    const chunks = [];
    let ended = false;
    let idx = 8;

    while (idx < len) {
        if (idx + 8 > len) {
            throw new Error('.png file ended prematurely: truncated chunk header');
        }

        const chunkLength = (
            (bytes[idx] << 24)
            | (bytes[idx + 1] << 16)
            | (bytes[idx + 2] << 8)
            | bytes[idx + 3]
        ) >>> 0;
        const typeStart = idx + 4;
        const dataStart = idx + 8;
        const name = String.fromCharCode(
            bytes[typeStart],
            bytes[typeStart + 1],
            bytes[typeStart + 2],
            bytes[typeStart + 3],
        );

        if (chunks.length === 0 && name !== 'IHDR') {
            throw new Error('IHDR header missing');
        }

        if (name === 'IEND') {
            ended = true;
            chunks.push({
                name,
                data: new Uint8Array(0),
            });
            break;
        }

        const dataEnd = dataStart + chunkLength;
        const crcOffset = dataEnd;
        if (crcOffset + 4 > len) {
            throw new Error(`.png file ended prematurely: truncated ${name} chunk`);
        }

        const crcActual = (
            (bytes[crcOffset] << 24)
            | (bytes[crcOffset + 1] << 16)
            | (bytes[crcOffset + 2] << 8)
            | bytes[crcOffset + 3]
        ) >>> 0;
        const crcExpect = crc32(bytes.subarray(typeStart, dataEnd));
        if (crcExpect !== crcActual) {
            throw new Error(`CRC values for ${name} header do not match, PNG file is likely corrupted`);
        }

        chunks.push({
            name,
            data: bytes.subarray(dataStart, dataEnd),
        });
        idx = crcOffset + 4;
    }

    if (!ended) {
        throw new Error('.png file ended prematurely: no IEND header was found');
    }

    return chunks;
}

/**
 * Checks whether a buffer is a structurally valid PNG image (valid header, CRCs,
 * `IHDR`, at least one `IDAT` chunk, and `IEND`).
 * @param {Uint8Array | Buffer | null | undefined} data
 * @returns {boolean}
 */
export function isValidPngBuffer(data) {
    if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array)) {
        return false;
    }
    if (!hasPngSignature(data)) {
        return false;
    }
    try {
        const chunks = extract(data);
        return chunks.some(chunk => chunk.name === 'IDAT');
    } catch {
        return false;
    }
}
