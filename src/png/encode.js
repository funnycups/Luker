import { Buffer } from 'node:buffer';
import { crc32 } from 'node:zlib';

/**
 * Encodes PNG chunks into a PNG file format buffer.
 * Uses native `zlib.crc32` and bulk TypedArray copy instead of byte-by-byte JS loops.
 * @param {Array<{ name: string; data: Uint8Array }>} chunks Array of PNG chunks
 * @returns {Buffer} Encoded PNG buffer
 * @copyright Based on https://github.com/hughsk/png-chunks-encode (MIT)
 */
export default function encode(chunks) {
    let totalSize = 8;
    for (let i = 0; i < chunks.length; i++) {
        totalSize += chunks[i].data.length + 12;
    }

    const output = Buffer.allocUnsafe(totalSize);
    output[0] = 0x89;
    output[1] = 0x50;
    output[2] = 0x4E;
    output[3] = 0x47;
    output[4] = 0x0D;
    output[5] = 0x0A;
    output[6] = 0x1A;
    output[7] = 0x0A;

    let idx = 8;
    for (let i = 0; i < chunks.length; i++) {
        const { name, data } = chunks[i];
        const size = data.length;

        output[idx++] = (size >>> 24) & 0xff;
        output[idx++] = (size >>> 16) & 0xff;
        output[idx++] = (size >>> 8) & 0xff;
        output[idx++] = size & 0xff;

        const typeStart = idx;
        output[idx++] = name.charCodeAt(0);
        output[idx++] = name.charCodeAt(1);
        output[idx++] = name.charCodeAt(2);
        output[idx++] = name.charCodeAt(3);

        if (size > 0) {
            output.set(data, idx);
            idx += size;
        }

        const crc = crc32(output.subarray(typeStart, idx));
        output[idx++] = (crc >>> 24) & 0xff;
        output[idx++] = (crc >>> 16) & 0xff;
        output[idx++] = (crc >>> 8) & 0xff;
        output[idx++] = crc & 0xff;
    }

    return output;
}
