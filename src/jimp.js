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
    pngFormat = pngMod.default;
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
