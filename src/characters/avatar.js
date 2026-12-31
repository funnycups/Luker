import fs from 'node:fs';
import { Buffer } from 'node:buffer';

import '../fetch-patch.js';
import { AVATAR_WIDTH, AVATAR_HEIGHT, DEFAULT_AVATAR_PATH } from '../constants.js';
import { getNativeImageEngine, sniffNativeImageFormat } from '../native/image.js';
import { assertImageWithinPixelBudget, isImagePixelLimitError } from '../media/image-limits.js';
import { isValidPngBuffer } from '../png/extract.js';

/** @type {Promise<typeof import('../jimp.js')> | null} */
let jimpModulePromise = null;

async function loadJimp() {
    if (!jimpModulePromise) {
        jimpModulePromise = import('../jimp.js').catch((error) => {
            jimpModulePromise = null;
            throw error;
        });
    }
    return jimpModulePromise;
}

function hasValidCrop(crop) {
    return Boolean(
        crop
        && typeof crop === 'object'
        && [crop.x, crop.y, crop.width, crop.height].every(x => typeof x === 'number'),
    );
}

/**
 * @typedef {Object} Crop
 * @property {number} x X-coordinate
 * @property {number} y Y-coordinate
 * @property {number} width Width
 * @property {number} height Height
 * @property {boolean} want_resize Resize the image to the standard avatar size
 */

/**
 * Applies avatar crop and resize operations to a Jimp image instance.
 * @param {object} jimp Jimp image instance
 * @param {Crop|undefined} [crop] Crop parameters
 * @returns {Promise<Buffer>} Processed PNG image buffer
 */
export async function applyAvatarCropResize(jimp, crop) {
    const { Jimp, JimpMime } = await loadJimp();
    if (!(jimp instanceof Jimp)) {
        throw new TypeError('Expected a Jimp instance');
    }

    const image = /** @type {InstanceType<typeof Jimp>} */ (jimp);
    let finalWidth = image.bitmap.width, finalHeight = image.bitmap.height;

    if (hasValidCrop(crop)) {
        image.crop({ x: crop.x, y: crop.y, w: crop.width, h: crop.height });
        if (crop.want_resize) {
            finalWidth = AVATAR_WIDTH;
            finalHeight = AVATAR_HEIGHT;
        } else {
            finalWidth = crop.width;
            finalHeight = crop.height;
        }
    }

    image.cover({ w: finalWidth, h: finalHeight });
    return await image.getBuffer(JimpMime.png);
}

function isValidPng(buffer) {
    const nativeImage = getNativeImageEngine();
    if (nativeImage) {
        return nativeImage.isValidPng(buffer);
    }
    return isValidPngBuffer(buffer);
}

/**
 * Processes an image buffer into a PNG avatar using the native C++20 image
 * engine when available (including PNG/JPEG/WebP/BMP/GIF on jitless runtimes),
 * falling back to Jimp only for formats the native decoder does not cover or
 * when no native binding is attached.
 * @param {Buffer} buffer Raw image bytes
 * @param {Crop|undefined} [crop] Optional crop parameters
 * @returns {Promise<Buffer>} PNG image buffer
 */
export async function processAvatarBuffer(buffer, crop) {
    const nativeImage = getNativeImageEngine();
    assertImageWithinPixelBudget(buffer, { nativeImage });
    if (hasValidCrop(crop) && !crop.want_resize) {
        const targetWidth = Math.round(crop.width);
        const targetHeight = Math.round(crop.height);
        if (targetWidth > 0 && targetHeight > 0) {
            assertImageWithinPixelBudget(null, { dimensions: { width: targetWidth, height: targetHeight } });
        }
    }

    if (nativeImage && sniffNativeImageFormat(buffer)) {
        /** @type {Record<string, any>} */
        const options = { format: 'png' };
        if (hasValidCrop(crop)) {
            options.crop = {
                x: crop.x,
                y: crop.y,
                width: crop.width,
                height: crop.height,
            };
            const finalWidth = crop.want_resize ? AVATAR_WIDTH : Math.round(crop.width);
            const finalHeight = crop.want_resize ? AVATAR_HEIGHT : Math.round(crop.height);
            options.resize = { width: finalWidth, height: finalHeight, mode: 'cover' };
        }
        const processed = await nativeImage.processImageAsync(buffer, options);
        return processed.buffer;
    }

    const { Jimp } = await loadJimp();
    const image = await Jimp.fromBuffer(buffer);
    return await applyAvatarCropResize(image, crop);
}

/**
 * Parses an image buffer and applies crop/resize if defined.
 * Valid PNG buffers without crop parameters pass through directly without decode/re-encode.
 * @param {Buffer} buffer Buffer of the image
 * @param {Crop|undefined} [crop] Crop parameters
 * @returns {Promise<Buffer>} PNG image buffer
 */
export async function parseImageBuffer(buffer, crop) {
    assertImageWithinPixelBudget(buffer);
    if (!hasValidCrop(crop) && isValidPng(buffer)) {
        return buffer;
    }
    return await processAvatarBuffer(buffer, crop);
}

function isMissingInputPath(inputFile) {
    return !Buffer.isBuffer(inputFile) && (typeof inputFile !== 'string' || !fs.existsSync(inputFile));
}

/**
 * Reads an image file and applies crop/resize if defined, falling back to raw
 * file bytes when an existing file uses a format the codec cannot decode (such as APNG).
 * Valid PNG files without crop parameters pass through directly without decode/re-encode.
 * @param {string} imgPath Path to the image file
 * @param {Crop|undefined} [crop] Crop parameters
 * @returns {Promise<Buffer>} Image buffer
 */
export async function tryReadImage(imgPath, crop) {
    if (!hasValidCrop(crop) && typeof imgPath === 'string') {
        const rawBuffer = await fs.promises.readFile(imgPath);
        assertImageWithinPixelBudget(rawBuffer);
        if (isValidPng(rawBuffer)) {
            return rawBuffer;
        }
        try {
            return await processAvatarBuffer(rawBuffer, crop);
        } catch (error) {
            if (isImagePixelLimitError(error)) {
                throw error;
            }
            // Unsupported formats cannot be decoded; preserve raw file bytes.
            console.error(`Failed to read image: ${imgPath}`, error);
            return rawBuffer;
        }
    }

    try {
        if (typeof imgPath === 'string') {
            const rawBuffer = await fs.promises.readFile(imgPath);
            return await processAvatarBuffer(rawBuffer, crop);
        }
        assertImageWithinPixelBudget(imgPath);
        const { Jimp } = await loadJimp();
        const rawImg = await Jimp.read(imgPath);
        return await applyAvatarCropResize(rawImg, crop);
    } catch (error) {
        if (isImagePixelLimitError(error)) {
            throw error;
        }
        if (error?.code === 'ENOENT' || typeof imgPath !== 'string' || !fs.existsSync(imgPath)) {
            throw error;
        }
        // Unsupported formats (e.g. APNG) cannot be decoded; preserve raw file bytes.
        console.error(`Failed to read image: ${imgPath}`, error);
        return fs.readFileSync(imgPath);
    }
}

/**
 * Loads an avatar image from a buffer or file path, falling back to `DEFAULT_AVATAR_PATH`
 * on read failure unless `allowMissingInputFallback` is false and the source file does not exist.
 * @param {string|Buffer} inputFile Path to the image file or image buffer
 * @param {Crop|undefined} [crop] Crop parameters
 * @param {object} [options]
 * @param {boolean} [options.allowMissingInputFallback=true]
 * @returns {Promise<Buffer>} Image buffer
 */
export async function loadAvatarImageBuffer(inputFile, crop, options = {}) {
    const { allowMissingInputFallback = true } = options && typeof options === 'object' ? options : {};
    if (!allowMissingInputFallback && isMissingInputPath(inputFile)) {
        throw new Error(`Source character image is missing: ${inputFile}`);
    }

    try {
        if (Buffer.isBuffer(inputFile)) {
            return await parseImageBuffer(inputFile, crop);
        }

        return await tryReadImage(inputFile, crop);
    } catch (error) {
        if (isImagePixelLimitError(error)) {
            throw error;
        }
        if (!allowMissingInputFallback && isMissingInputPath(inputFile)) {
            throw new Error(`Source character image is missing: ${inputFile}`);
        }
        const message = Buffer.isBuffer(inputFile) ? 'Failed to read image buffer.' : `Failed to read image: ${inputFile}.`;
        console.warn(message, 'Using a fallback image.', error);
        return await fs.promises.readFile(DEFAULT_AVATAR_PATH);
    }
}
