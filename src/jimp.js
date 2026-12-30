import { createJimp } from '@jimp/core';
import { HAS_WASM } from './runtime-capabilities.js';

// Other image formats
import bmp, { msBmp } from '@jimp/js-bmp';
import gif from '@jimp/js-gif';
import tiff from '@jimp/js-tiff';

// Plugins
import * as blit from '@jimp/plugin-blit';
import * as circle from '@jimp/plugin-circle';
import * as color from '@jimp/plugin-color';
import * as contain from '@jimp/plugin-contain';
import * as cover from '@jimp/plugin-cover';
import * as crop from '@jimp/plugin-crop';
import * as displace from '@jimp/plugin-displace';
import * as fisheye from '@jimp/plugin-fisheye';
import * as flip from '@jimp/plugin-flip';
import * as mask from '@jimp/plugin-mask';
import * as resize from '@jimp/plugin-resize';
import * as rotate from '@jimp/plugin-rotate';
import * as threshold from '@jimp/plugin-threshold';
import * as quantize from '@jimp/plugin-quantize';

const defaultPlugins = [
    blit.methods,
    circle.methods,
    color.methods,
    contain.methods,
    cover.methods,
    crop.methods,
    displace.methods,
    fisheye.methods,
    flip.methods,
    mask.methods,
    resize.methods,
    rotate.methods,
    threshold.methods,
    quantize.methods,
];

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Ancillary PNG chunks before IDAT that affect pixel, alpha, color, or frame decoding.
const RENDERING_PRE_IDAT_CHUNKS = new Set([
    'tRNS',
    'gAMA',
    'cHRM',
    'sRGB',
    'iCCP',
    'cICP',
    'mDCV',
    'cLLI',
    'sBIT',
    'bKGD',
    'pHYs',
    'acTL',
    'fcTL',
]);

/**
 * Strips non-rendering ancillary chunks appearing before the first IDAT chunk so
 * the WASM PNG decoder does not fail on pre-IDAT metadata chunks exceeding its
 * 1 MiB per-chunk limit. Returns the original input untouched when nothing needs
 * removal or the buffer is not a well-formed PNG up to IDAT.
 *
 * @param {Buffer | Uint8Array | ArrayBuffer} data Raw PNG bytes
 * @returns {Buffer | Uint8Array | ArrayBuffer} Sanitized PNG bytes or original input
 */
function stripNonRenderingPreIdatPngChunks(data) {
    const bytes = data instanceof Uint8Array
        ? data
        : (data instanceof ArrayBuffer ? new Uint8Array(data) : null);
    if (!bytes || bytes.length < PNG_SIGNATURE.length) {
        return data;
    }
    for (let i = 0; i < PNG_SIGNATURE.length; i++) {
        if (bytes[i] !== PNG_SIGNATURE[i]) {
            return data;
        }
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    /** @type {Array<[number, number]>} */
    const keptRanges = [[0, PNG_SIGNATURE.length]];
    let offset = PNG_SIGNATURE.length;
    let droppedAny = false;

    while (offset + 12 <= bytes.length) {
        const chunkLength = view.getUint32(offset, false);
        const chunkEnd = offset + 12 + chunkLength;
        if (chunkEnd > bytes.length) {
            return data;
        }

        const type0 = bytes[offset + 4];
        const type1 = bytes[offset + 5];
        const type2 = bytes[offset + 6];
        const type3 = bytes[offset + 7];
        const type = String.fromCharCode(type0, type1, type2, type3);

        if (type === 'IDAT') {
            if (!droppedAny) {
                return data;
            }
            keptRanges.push([offset, bytes.length]);
            let totalLength = 0;
            for (const [start, end] of keptRanges) {
                totalLength += end - start;
            }
            const out = new Uint8Array(totalLength);
            let writeOffset = 0;
            for (const [start, end] of keptRanges) {
                out.set(bytes.subarray(start, end), writeOffset);
                writeOffset += end - start;
            }
            return out;
        }

        if (type === 'IEND') {
            return data;
        }

        const isCritical = (type0 & 0x20) === 0;
        if (isCritical || RENDERING_PRE_IDAT_CHUNKS.has(type)) {
            keptRanges.push([offset, chunkEnd]);
        } else {
            droppedAny = true;
        }

        offset = chunkEnd;
    }

    return data;
}

function wrapWasmPngFormat(basePngFormat) {
    return () => {
        const format = basePngFormat();
        return {
            ...format,
            decode: (data, ...rest) => format.decode(stripNonRenderingPreIdatPngChunks(data), ...rest),
        };
    };
}

// WASM codecs need executable memory; without it (jitless), dynamically load
// only the pure-JS png/jpeg codecs so WASM binaries are never parsed into
// memory (and skip the unused pure-JS codecs when WASM is available). AVIF and
// WebP have no JS codec, so they are unsupported on jitless runtimes and
// @jimp/core throws a generic error for an unregistered format.
let optimizedFormats;
let jpegFormat;
let pngFormat;
if (HAS_WASM) {
    const [webpMod, pngMod, jpegMod, avifMod] = await Promise.all([
        import('@jimp/wasm-webp'),
        import('@jimp/wasm-png'),
        import('@jimp/wasm-jpeg'),
        import('@jimp/wasm-avif'),
    ]);
    pngFormat = wrapWasmPngFormat(pngMod.default);
    jpegFormat = jpegMod.default;
    optimizedFormats = [webpMod.default, pngFormat, jpegFormat, avifMod.default];
} else {
    const [jsPngMod, jsJpegMod] = await Promise.all([
        import('@jimp/js-png'),
        import('@jimp/js-jpeg'),
    ]);
    pngFormat = jsPngMod.default;
    jpegFormat = jsJpegMod.default;
    optimizedFormats = [pngFormat, jpegFormat];
}

const Jimp = createJimp({
    formats: [...optimizedFormats, bmp, msBmp, gif, tiff],
    plugins: [...defaultPlugins],
});

const JimpMime = {
    bmp: bmp().mime,
    gif: gif().mime,
    jpeg: jpegFormat().mime,
    png: pngFormat().mime,
    tiff: tiff().mime,
};

export default Jimp;

export { Jimp, JimpMime };
