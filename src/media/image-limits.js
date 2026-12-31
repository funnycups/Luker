// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';

import { imageSize } from 'image-size';

import { getNativeImageEngine, sniffNativeImageFormat } from '../native/image.js';
import { resolveEffectiveServerMemoryBytes } from '../util/memory-budget.js';

export const RGBA_BYTES_PER_PIXEL = 4;

// Full-image decode + clone/resize/encode pipelines (Jimp/WASM or native-core)
// routinely hold up to ~4 concurrent RGBA pixel buffers in flight at peak.
const DECODE_PEAK_COPY_FACTOR = 4;
const SINGLE_DECODE_MEMORY_FRACTION = 0.4;

// downstream-limit(hardware): 100M pixels expands to ~381 MiB per RGBA buffer (~1.5 GiB across 4 peak decode/resize/encode copies), bounding single-image memory below V8 4 GiB heap and container OOMKill limits
export const MAX_IMAGE_DECODE_PIXELS = 100_000_000;

// downstream-limit(hardware): guarantees 25M pixels (~100 MiB RGBA) remains decodable on low-memory runtimes so standard 12-24MP camera photos are not rejected
const MIN_IMAGE_DECODE_PIXELS = 25_000_000;

/**
 * @typedef {Object} ProbedImageDimensions
 * @property {number} width
 * @property {number} height
 * @property {string | null} format
 * @property {boolean} isAnimated
 * @property {boolean} probedWithNative
 */

/**
 * @typedef {Object} ImagePixelBudgetResult
 * @property {boolean} known - Whether image dimensions could be extracted from headers.
 * @property {boolean} withinBudget - Whether the image fits within the safe pixel decode budget.
 * @property {number | null} width
 * @property {number | null} height
 * @property {number | null} pixels
 * @property {number | null} rgbaBytes
 * @property {string | null} format
 * @property {number} maxPixels
 * @property {number} maxRgbaBytes
 * @property {number} effectiveMemoryBytes
 */

/**
 * Error thrown when an image's header-declared pixel dimensions exceed the safe
 * RGBA decode memory budget.
 */
export class ImagePixelLimitError extends Error {
    /**
     * @param {{
     *   width: number,
     *   height: number,
     *   pixels: number,
     *   maxPixels: number,
     *   rgbaBytes: number,
     *   maxRgbaBytes: number,
     *   format?: string | null,
     * }} details
     */
    constructor({ width, height, pixels, maxPixels, rgbaBytes, maxRgbaBytes, format = null }) {
        const actualMpx = (pixels / 1_000_000).toFixed(1).replace(/\.0$/, '');
        const limitMpx = (maxPixels / 1_000_000).toFixed(1).replace(/\.0$/, '');
        const actualMiB = Math.round(rgbaBytes / (1024 * 1024));
        const limitMiB = Math.round(maxRgbaBytes / (1024 * 1024));
        super(
            `Image dimensions ${width}x${height} (${actualMpx}M pixels, ${actualMiB} MiB RGBA) `
            + `exceed the safe decode limit of ${maxPixels.toLocaleString('en-US')} pixels `
            + `(${limitMpx}M pixels, ${limitMiB} MiB RGBA).`,
        );
        this.name = 'ImagePixelLimitError';
        this.code = 'IMAGE_PIXEL_LIMIT_EXCEEDED';
        this.status = 413;
        this.width = width;
        this.height = height;
        this.pixels = pixels;
        this.maxPixels = maxPixels;
        this.rgbaBytes = rgbaBytes;
        this.maxRgbaBytes = maxRgbaBytes;
        this.format = format;
    }
}

/**
 * Returns whether an error represents an image decode pixel/size budget violation
 * from either the JS header guard or the native C++ image engine.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isImagePixelLimitError(error) {
    if (!error || typeof error !== 'object') {
        return false;
    }
    const err = /** @type {{ code?: unknown }} */ (error);
    return error instanceof ImagePixelLimitError
        || err.code === 'IMAGE_PIXEL_LIMIT_EXCEEDED'
        || err.code === 'IMAGE_TOO_LARGE';
}

function isPositiveFiniteInt(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Computes the safe single-image pixel decode ceiling from the process's
 * effective physical/cgroup/V8 memory ceiling.
 *
 * @param {{
 *   maxPixels?: number,
 *   effectiveMemoryBytes?: number,
 *   platform?: string,
 *   hasWasm?: boolean,
 * }} [options]
 * @returns {{ maxPixels: number, maxRgbaBytes: number, effectiveMemoryBytes: number }}
 */
export function resolveImageDecodePixelBudget(options = {}) {
    const effectiveMemoryBytes = resolveEffectiveServerMemoryBytes({
        effectiveMemoryBytes: options?.effectiveMemoryBytes,
        platform: options?.platform,
        hasWasm: options?.hasWasm,
    });

    if (options?.maxPixels !== undefined) {
        if (!isPositiveFiniteInt(options.maxPixels)) {
            throw new RangeError(`image-limits: maxPixels must be a positive finite number, got ${String(options.maxPixels)}`);
        }
        const maxPixels = Math.floor(options.maxPixels);
        return {
            maxPixels,
            maxRgbaBytes: maxPixels * RGBA_BYTES_PER_PIXEL,
            effectiveMemoryBytes,
        };
    }

    const bytesPerPixelAtPeak = RGBA_BYTES_PER_PIXEL * DECODE_PEAK_COPY_FACTOR;
    const memoryDrivenPixels = Math.floor(
        (effectiveMemoryBytes * SINGLE_DECODE_MEMORY_FRACTION) / bytesPerPixelAtPeak,
    );
    const maxPixels = Math.max(
        MIN_IMAGE_DECODE_PIXELS,
        Math.min(MAX_IMAGE_DECODE_PIXELS, memoryDrivenPixels),
    );

    return {
        maxPixels,
        maxRgbaBytes: maxPixels * RGBA_BYTES_PER_PIXEL,
        effectiveMemoryBytes,
    };
}

function toUint8Array(input) {
    if (!input) return null;
    if (Buffer.isBuffer(input)) return input;
    if (input instanceof Uint8Array) return input;
    if (ArrayBuffer.isView(input)) {
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (input instanceof ArrayBuffer) {
        return new Uint8Array(input);
    }
    return null;
}

/**
 * Extracts header-level image dimensions without decoding any pixel payloads.
 * Uses `native-core` when available for native formats, falling back to `image-size`.
 *
 * @param {Buffer | Uint8Array | ArrayBuffer} buffer
 * @param {{ nativeImage?: Record<string, any> | null }} [options]
 * @returns {ProbedImageDimensions | null}
 */
export function probeImageDimensions(buffer, options = {}) {
    const bytes = toUint8Array(buffer);
    if (!bytes || bytes.byteLength === 0) {
        return null;
    }

    const nativeImage = options?.nativeImage !== undefined
        ? options.nativeImage
        : getNativeImageEngine();

    if (nativeImage && typeof nativeImage.probeImage === 'function' && sniffNativeImageFormat(bytes)) {
        try {
            const probed = nativeImage.probeImage(bytes);
            if (isPositiveFiniteInt(probed?.width) && isPositiveFiniteInt(probed?.height)) {
                return {
                    width: Math.floor(probed.width),
                    height: Math.floor(probed.height),
                    format: typeof probed.format === 'string' ? probed.format : null,
                    isAnimated: Boolean(probed.isAnimated),
                    probedWithNative: true,
                };
            }
        } catch {
            // Fall through to image-size header probing below.
        }
    }

    try {
        const dims = imageSize(bytes);
        if (!dims) {
            return null;
        }

        let bestWidth = isPositiveFiniteInt(dims.width) ? Math.floor(dims.width) : 0;
        let bestHeight = isPositiveFiniteInt(dims.height) ? Math.floor(dims.height) : 0;
        let bestPixels = bestWidth * bestHeight;

        // Multi-frame containers (ICO/CUR/multi-page TIFF) can embed a frame
        // larger than the primary header dimensions.
        if (Array.isArray(dims.images)) {
            for (const frame of dims.images) {
                if (isPositiveFiniteInt(frame?.width) && isPositiveFiniteInt(frame?.height)) {
                    const fw = Math.floor(frame.width);
                    const fh = Math.floor(frame.height);
                    const fp = fw * fh;
                    if (fp > bestPixels) {
                        bestWidth = fw;
                        bestHeight = fh;
                        bestPixels = fp;
                    }
                }
            }
        }

        if (bestWidth <= 0 || bestHeight <= 0) {
            return null;
        }

        return {
            width: bestWidth,
            height: bestHeight,
            format: typeof dims.type === 'string' ? dims.type : null,
            isAnimated: dims.type === 'gif',
            probedWithNative: false,
        };
    } catch {
        return null;
    }
}

/**
 * Inspects an image buffer (or pre-probed dimensions) against the safe RGBA
 * decode pixel budget without decoding pixel data.
 *
 * @param {Buffer | Uint8Array | ArrayBuffer | null | undefined} buffer
 * @param {{
 *   dimensions?: { width: number, height: number, format?: string | null } | null,
 *   nativeImage?: Record<string, any> | null,
 *   maxPixels?: number,
 *   effectiveMemoryBytes?: number,
 *   platform?: string,
 *   hasWasm?: boolean,
 * }} [options]
 * @returns {ImagePixelBudgetResult}
 */
export function inspectImagePixelBudget(buffer, options = {}) {
    const budget = resolveImageDecodePixelBudget(options);
    const provided = options?.dimensions;
    const probed = (provided && isPositiveFiniteInt(provided.width) && isPositiveFiniteInt(provided.height))
        ? {
            width: Math.floor(provided.width),
            height: Math.floor(provided.height),
            format: typeof provided.format === 'string' ? provided.format : null,
        }
        : probeImageDimensions(buffer, options);

    if (!probed) {
        return {
            known: false,
            withinBudget: true,
            width: null,
            height: null,
            pixels: null,
            rgbaBytes: null,
            format: null,
            maxPixels: budget.maxPixels,
            maxRgbaBytes: budget.maxRgbaBytes,
            effectiveMemoryBytes: budget.effectiveMemoryBytes,
        };
    }

    const pixels = probed.width * probed.height;
    const rgbaBytes = pixels * RGBA_BYTES_PER_PIXEL;
    const withinBudget = Number.isFinite(pixels) && pixels > 0 && pixels <= budget.maxPixels;

    return {
        known: true,
        withinBudget,
        width: probed.width,
        height: probed.height,
        pixels,
        rgbaBytes,
        format: probed.format,
        maxPixels: budget.maxPixels,
        maxRgbaBytes: budget.maxRgbaBytes,
        effectiveMemoryBytes: budget.effectiveMemoryBytes,
    };
}

/**
 * Asserts that an image buffer (or pre-probed dimensions) fits within the safe
 * RGBA decode pixel budget; throws `ImagePixelLimitError` (status 413) if not.
 *
 * @param {Buffer | Uint8Array | ArrayBuffer | null | undefined} buffer
 * @param {{
 *   dimensions?: { width: number, height: number, format?: string | null } | null,
 *   nativeImage?: Record<string, any> | null,
 *   maxPixels?: number,
 *   effectiveMemoryBytes?: number,
 *   platform?: string,
 *   hasWasm?: boolean,
 * }} [options]
 * @returns {ImagePixelBudgetResult}
 */
export function assertImageWithinPixelBudget(buffer, options = {}) {
    const result = inspectImagePixelBudget(buffer, options);
    if (result.known && !result.withinBudget) {
        throw new ImagePixelLimitError({
            width: /** @type {number} */ (result.width),
            height: /** @type {number} */ (result.height),
            pixels: /** @type {number} */ (result.pixels),
            maxPixels: result.maxPixels,
            rgbaBytes: /** @type {number} */ (result.rgbaBytes),
            maxRgbaBytes: result.maxRgbaBytes,
            format: result.format,
        });
    }
    return result;
}
