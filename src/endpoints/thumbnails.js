import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import { imageSize as sizeOf } from 'image-size';

import { getConfigValue, resolvePathWithinParent } from '../util.js';
import { stripCharacterMetadata } from '../character-card-parser.js';
import { getNativeImageEngine, sniffNativeImageFormat } from '../native/image.js';
import { inspectImagePixelBudget } from '../media/image-limits.js';
import { HAS_WASM } from '../runtime-capabilities.js';
import { getThumbnailResolution, isAnimatedWebP, isAnimatedApng, thumbnailDimensions as dimensions } from './image-metadata.js';
import {
    PRIVATE_REVALIDATE_CACHE_CONTROL,
    buildPrivateFileEtag,
    getRequestAccountScope,
} from '../http-resource-cache.js';
import {
    acceptsWebp,
    getWebpQuality,
    isFileWebpMagic,
    isIfNoneMatchHit,
    isImageVariantsEnabled,
    tryServeCachedThumbnailWebp,
} from '../media/image-variants.js';
import { getThumbnailFolder, invalidateThumbnail } from '../media/thumbnails.js';

/** @type {Promise<{ Jimp: any, JimpMime: any, ResizeStrategy: any }> | null} */
let jimpDepsPromise = null;

async function loadJimpDeps() {
    if (!jimpDepsPromise) {
        jimpDepsPromise = Promise.all([
            import('../jimp.js'),
            import('@jimp/plugin-resize'),
        ]).then(([jimpMod, resizeMod]) => ({
            Jimp: jimpMod.Jimp,
            JimpMime: jimpMod.JimpMime,
            ResizeStrategy: resizeMod.ResizeStrategy,
        })).catch((error) => {
            jimpDepsPromise = null;
            throw error;
        });
    }
    return jimpDepsPromise;
}

export { invalidateThumbnail };

export const publicRouter = express.Router();
export const apiRouter = express.Router();

export const SKIPPED_EXTENSIONS = new Set(['.apng', '.mp4', '.webm', '.avi', '.mkv', '.flv', '.gif']);
export const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.apng']);

function isThumbnailsEnabled() {
    return !!getConfigValue('thumbnails.enabled', true, 'boolean');
}

function getThumbnailQuality() {
    // downstream-limit(protocol): JPEG encoder quality specification defines valid range as integer 1..100
    return Math.min(100, Math.max(1, parseInt(getConfigValue('thumbnails.quality', 95, 'number'))));
}

/**
 * Returns the configured thumbnail encoding format (`'png'`, `'webp'`, or `'jpeg'`).
 * @returns {'png' | 'webp' | 'jpeg'}
 */
function getThumbnailFormat() {
    const raw = String(getConfigValue('thumbnails.format', 'webp')).toLowerCase().trim();
    if (raw === 'png') return 'png';
    if (raw === 'jpg' || raw === 'jpeg') return 'jpeg';
    return 'webp';
}

/**
 * @typedef {'bg' | 'avatar' | 'persona'} ThumbnailType
 */


/**
 * Gets a path to the original images folder based on the type.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {ThumbnailType} type Thumbnail type
 * @returns {string} Path to the original images folder
 */
function getOriginalFolder(directories, type) {
    let originalFolder;

    switch (type) {
        case 'bg':
            originalFolder = directories.backgrounds;
            break;
        case 'avatar':
            originalFolder = directories.characters;
            break;
        case 'persona':
            originalFolder = directories.avatars;
            break;
    }

    return originalFolder;
}

/**
 * Generates or retrieves a thumbnail for a given file.
 * @param {import('../users.js').UserDirectoryList} directories - User's directory configuration.
 * @param {ThumbnailType} type - Type of thumbnail ('bg', 'avatar', 'persona').
 * @param {string} file - The filename of the image.
 * @param {boolean} [forceGenerate=false] - Whether to force generation even if a thumbnail exists.
 * @param {boolean|null} [isKnownAnimated=null] - If true, skips generation. If false, assumes static. If null, checks.
 * @returns {Promise<{path: string|null, aspectRatio: number|null, resolution: number|null}>} Path to thumbnail, its aspect ratio, and resolution.
 */
export async function generateThumbnail(directories, type, file, forceGenerate = false, isKnownAnimated = null) {
    // If the caller has already determined the file is animated, skip processing.
    if (isKnownAnimated) {
        return { path: null, aspectRatio: null, resolution: null };
    }

    const thumbnailFolder = getThumbnailFolder(directories, type);
    const originalFolder = getOriginalFolder(directories, type);
    if (thumbnailFolder === undefined || originalFolder === undefined) throw new Error('Invalid thumbnail type');
    const pathToCachedFile = path.join(thumbnailFolder, file);

    try {
        const pathToOriginalFile = path.join(originalFolder, file);

        // Check if thumbnail already exists and return it if not forcing regeneration
        if (!forceGenerate && fs.existsSync(pathToCachedFile)) {
            try {
                // Check if original image was updated after thumbnail creation
                const originalFileExists = fs.existsSync(pathToOriginalFile);
                if (originalFileExists) {
                    const originalStat = fs.statSync(pathToOriginalFile);
                    const cachedStat = fs.statSync(pathToCachedFile);

                    if (originalStat.mtimeMs > cachedStat.ctimeMs) {
                        // Original file changed, regenerate thumbnail
                        forceGenerate = true;
                    }
                }

                if (!forceGenerate) {
                    const buffer = fs.readFileSync(pathToCachedFile);
                    const nativeImage = getNativeImageEngine();
                    const fileDimensions = (nativeImage && sniffNativeImageFormat(buffer))
                        ? nativeImage.probeImage(buffer)
                        : sizeOf(buffer);
                    const ratio = (fileDimensions.height > 0) ? (fileDimensions.width / fileDimensions.height) : 1.0;
                    // When a thumbnail exists, return the current resolution from config so the JSON can be updated.
                    const resolution = getThumbnailResolution(type);
                    return { path: pathToCachedFile, aspectRatio: ratio, resolution };
                }
            } catch (e) {
                forceGenerate = true;
            }
        }
        if (!fs.existsSync(pathToOriginalFile)) {
            console.error(`[generateThumbnail] Cannot generate thumbnail, original file not found: ${pathToOriginalFile}`);
            return { path: null, aspectRatio: null, resolution: null };
        }

        const fileExtension = path.extname(file).toLowerCase();

        // For WebP files, we must check if they are animated, as Jimp cannot process them.
        // If isKnownAnimated is false, we assume the caller knows it is static and skip this check.
        if (fileExtension === '.webp' && isKnownAnimated !== false) {
            const buffer = fs.readFileSync(pathToOriginalFile);
            const isAnimated = isAnimatedWebP(buffer);
            if (isAnimated) {
                // The client is expected to handle it.
                return { path: null, aspectRatio: null, resolution: null };
            }
        }

        // For PNG files, check if they are actually APNGs.
        if (fileExtension === '.png' && isKnownAnimated !== false) {
            const buffer = fs.readFileSync(pathToOriginalFile);
            const isAnimated = isAnimatedApng(buffer);
            if (isAnimated) {
                // The client is expected to handle it.
                return { path: null, aspectRatio: null, resolution: null };
            }
        }

        if (SKIPPED_EXTENSIONS.has(fileExtension)) {
            return { path: null, aspectRatio: null, resolution: null };
        }

        // Process the image to generate thumbnail
        const result = await processSingleImage(file, originalFolder, thumbnailFolder, type);
        if (result.success) {
            return { path: pathToCachedFile, aspectRatio: result.aspectRatio ?? null, resolution: result.resolution ?? null };
        }
        if (!result.skipped) {
            console.error(`[generateThumbnail] Failed to process image ${file}:`, result.error);
        }
        return { path: null, aspectRatio: null, resolution: null };
    } catch (error) {
        console.error(`[generateThumbnail] Unexpected error processing ${file}:`, error);
        return { path: null, aspectRatio: null, resolution: null };
    }
}

/**
 * Processes a single image to generate its thumbnail.
 * @param {string} file - The filename of the image.
 * @param {string} originalFolder - Path to the original image folder.
 * @param {string} thumbnailFolder - Path to the thumbnail output folder.
 * @param {ThumbnailType} type - The type of thumbnail to generate.
 * @returns {Promise<{success: boolean, skipped?: boolean, filename?: string, error?: string, aspectRatio?: number, resolution?: number}>} Result of the processing.
 */
async function processSingleImage(file, originalFolder, thumbnailFolder, type) {
    const pathToOriginalFile = path.join(originalFolder, file);
    const pathToCachedFile = path.join(thumbnailFolder, file);

    try {
        const fileBuffer = fs.readFileSync(pathToOriginalFile);
        const thumbnailResolution = getThumbnailResolution(type);
        const nativeImage = getNativeImageEngine();
        const pixelBudget = inspectImagePixelBudget(fileBuffer, { nativeImage });
        if (pixelBudget.known && !pixelBudget.withinBudget) {
            console.warn(
                `[Thumbnails] Skipping thumbnail generation for ${file}: `
                + `${pixelBudget.width}x${pixelBudget.height} (${pixelBudget.pixels} pixels) exceeds decode budget (${pixelBudget.maxPixels} pixels).`,
            );
            return {
                success: false,
                skipped: true,
                filename: file,
                error: `Image dimensions ${pixelBudget.width}x${pixelBudget.height} exceed decode pixel budget.`,
            };
        }

        const nativeFormat = nativeImage ? sniffNativeImageFormat(fileBuffer) : null;

        if (nativeImage && nativeFormat) {
            const outputFormat = getThumbnailFormat();
            const quality = getThumbnailQuality();
            /** @type {Record<string, any>} */
            const options = {
                format: outputFormat,
                quality,
                maxPixels: pixelBudget.maxPixels,
            };

            if (type === 'bg') {
                const probed = nativeImage.probeImage(fileBuffer);
                const aspectRatio = (probed.height > 0) ? (probed.width / probed.height) : 1.0;
                const [configWidth, configHeight] = dimensions[type];
                const targetPixelArea = configWidth * configHeight;
                const thumbWidth = Math.max(1, Math.round(Math.sqrt(targetPixelArea * aspectRatio)));
                const thumbHeight = Math.max(1, Math.round(Math.sqrt(targetPixelArea / aspectRatio)));
                options.resize = { width: thumbWidth, height: thumbHeight, mode: 'exact' };
            } else if (type === 'avatar' || type === 'persona') {
                const [configWidth, configHeight] = dimensions[type];
                options.resize = { width: configWidth, height: configHeight, mode: 'cover' };
            }

            const processed = await nativeImage.processImageAsync(fileBuffer, options);
            const aspectRatio = (processed.sourceHeight > 0)
                ? (processed.sourceWidth / processed.sourceHeight)
                : 1.0;

            fs.mkdirSync(path.dirname(pathToCachedFile), { recursive: true });
            writeFileAtomicSync(pathToCachedFile, processed.buffer);

            return { success: true, aspectRatio, resolution: thumbnailResolution };
        }

        const { Jimp, JimpMime, ResizeStrategy } = await loadJimpDeps();
        const image = await Jimp.read(fileBuffer);

        // Calculate aspect ratio from original image dimensions
        const originalWidth = image.bitmap.width;
        const originalHeight = image.bitmap.height;
        const aspectRatio = (originalHeight > 0) ? (originalWidth / originalHeight) : 1.0;

        const thumbImage = image.clone();

        if (type === 'bg') {
            const [configWidth, configHeight] = dimensions[type];
            const targetPixelArea = configWidth * configHeight;

            // Calculate thumbnail dimensions to maintain target pixel area while preserving aspect ratio
            // For aspect ratio w:h, if area = w*h and ratio = w/h, then:
            // w = sqrt(area * ratio) and h = sqrt(area / ratio)
            const thumbWidth = Math.round(Math.sqrt(targetPixelArea * aspectRatio));
            const thumbHeight = Math.round(Math.sqrt(targetPixelArea / aspectRatio));

            thumbImage.resize({ w: thumbWidth, h: thumbHeight, mode: ResizeStrategy.BILINEAR });
        } else if (type === 'avatar' || type === 'persona') {
            // Crop and resize to fixed dimensions
            const [configWidth, configHeight] = dimensions[type];
            thumbImage.cover({ w: configWidth, h: configHeight });
        }

        const outputFormat = getThumbnailFormat();
        let buffer;
        if (outputFormat === 'png') {
            buffer = await thumbImage.getBuffer(JimpMime.png);
        } else if (outputFormat === 'webp') {
            if (!HAS_WASM) {
                throw new Error('WebP thumbnail encoding requires native image engine or WASM support');
            }
            buffer = await thumbImage.getBuffer('image/webp', { quality: getThumbnailQuality() });
        } else {
            buffer = await thumbImage.getBuffer(JimpMime.jpeg, { quality: getThumbnailQuality(), jpegColorSpace: 'ycbcr' });
        }

        fs.mkdirSync(path.dirname(pathToCachedFile), { recursive: true });
        writeFileAtomicSync(pathToCachedFile, buffer);

        return { success: true, aspectRatio, resolution: thumbnailResolution };
    } catch (error) {
        console.warn(`[Thumbnails] Failed to process image ${file}:`, error);
        return { success: false, filename: file, error: error.message };
    }
}

/**
 * Public endpoint for serving thumbnails.
 * @param {express.Request} request - The Express request object.
 * @param {express.Response} response - The Express response object.
 */
publicRouter.get('/', async function (request, response) {
    try {
        const { file: rawFile, type, animated } = request.query;
        if (typeof rawFile !== 'string' || typeof type !== 'string') return response.sendStatus(400);
        if (!(type === 'bg' || type === 'avatar' || type === 'persona')) {
            return response.sendStatus(400);
        }

        response.setHeader('Cache-Control', PRIVATE_REVALIDATE_CACHE_CONTROL);
        response.setHeader('Vary', 'Accept');
        const accountScope = getRequestAccountScope(request);

        const serveOriginal = () => {
            const folder = getOriginalFolder(request.user.directories, type);
            const pathToOriginalFile = resolvePathWithinParent(folder, rawFile);
            if (!pathToOriginalFile) return response.sendStatus(403);
            let stat;
            try {
                stat = fs.statSync(pathToOriginalFile);
            } catch {
                return response.sendStatus(404);
            }
            if (!stat.isFile()) return response.sendStatus(404);
            if (type === 'avatar' && path.extname(pathToOriginalFile).toLowerCase() === '.png') {
                const etag = buildPrivateFileEtag({
                    accountScope,
                    mtimeMs: stat.mtimeMs,
                    size: stat.size,
                    discriminator: 'orig-png',
                });
                response.setHeader('ETag', etag);
                if (isIfNoneMatchHit(request.headers['if-none-match'], etag)) {
                    return response.status(304).end();
                }
                const image = stripCharacterMetadata(fs.readFileSync(pathToOriginalFile));
                response.setHeader('Content-Type', 'image/png');
                return response.send(image);
            }
            response.setHeader('ETag', buildPrivateFileEtag({
                accountScope,
                mtimeMs: stat.mtimeMs,
                size: stat.size,
                discriminator: 'orig',
            }));
            return response.sendFile(pathToOriginalFile);
        };

        if (!isThumbnailsEnabled()) {
            return serveOriginal();
        }

        const animatedEnabled = animated === 'true';
        const fileExtension = path.extname(rawFile).toLowerCase();
        const isAnimatedFormat = SKIPPED_EXTENSIONS.has(fileExtension);

        // Serve original for animated formats or GIFs
        if (animatedEnabled && isAnimatedFormat) {
            return serveOriginal();
        }

        if (fileExtension === '.gif') {
            return serveOriginal();
        }

        const thumbnailFolder = getThumbnailFolder(request.user.directories, type);
        const pathToCachedFile = resolvePathWithinParent(thumbnailFolder, rawFile);
        if (!pathToCachedFile) return response.sendStatus(403);

        // Try to generate thumbnail if it doesn't exist
        if (!fs.existsSync(pathToCachedFile)) {
            const thumbResult = await generateThumbnail(request.user.directories, type, rawFile, false);
            // If generation failed (path is null), serve the original file
            if (!thumbResult.path) {
                return serveOriginal();
            }
        }

        if (fs.existsSync(pathToCachedFile)) {
            if (await isFileWebpMagic(pathToCachedFile)) {
                const stat = await fs.promises.stat(pathToCachedFile);
                response.setHeader('ETag', buildPrivateFileEtag({
                    accountScope,
                    mtimeMs: stat.mtimeMs,
                    size: stat.size,
                    discriminator: 'thumb-webp',
                }));
                response.setHeader('Content-Type', 'image/webp');
                return response.sendFile(pathToCachedFile, { dotfiles: 'allow' });
            }

            const requestedFmt = typeof request.query.fmt === 'string'
                ? request.query.fmt.toLowerCase().trim()
                : '';
            const configuredFormat = getThumbnailFormat();
            const wantsWebp = requestedFmt === 'webp'
                || (requestedFmt === '' && (
                    configuredFormat === 'webp'
                    || (isImageVariantsEnabled() && acceptsWebp(request.headers.accept))
                ));

            if (wantsWebp) {
                const quality = configuredFormat === 'webp' ? getThumbnailQuality() : getWebpQuality();
                const served = await tryServeCachedThumbnailWebp(request, response, pathToCachedFile, { quality });
                if (served) {
                    return;
                }
            }

            const stat = await fs.promises.stat(pathToCachedFile);
            response.setHeader('ETag', buildPrivateFileEtag({
                accountScope,
                mtimeMs: stat.mtimeMs,
                size: stat.size,
                discriminator: 'thumb-raw',
            }));
            return response.sendFile(pathToCachedFile, { dotfiles: 'allow' });
        }

        // Send a 404 so the frontend can display a placeholder
        return response.sendStatus(404);
    } catch (error) {
        console.error('Failed getting thumbnail', error);
        return response.sendStatus(500);
    }
});

export const router = express.Router();
router.use(publicRouter);
router.use(apiRouter);
