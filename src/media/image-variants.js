import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { imageSize as sizeOf } from 'image-size';

import { getRequestAccountScope } from '../http-resource-cache.js';
import { inspectImagePixelBudget } from './image-limits.js';
import { getNativeImageEngine, sniffNativeImageFormat } from '../native/image.js';
import { HAS_WASM } from '../runtime-capabilities.js';
import { getConfigValue } from '../util.js';

/**
 * Discrete width buckets covering gallery thumbnails, mobile 1x-2x viewports,
 * and desktop widths so arbitrary `?w=` values cannot fragment proxy or browser caches.
 */
export const IMAGE_WIDTH_BUCKETS = Object.freeze([320, 640, 960, 1440, 1920]);

/**
 * Static raster image extensions eligible for on-the-fly variant conversion.
 * Animated/vector/video formats (`.gif`, `.svg`, `.apng`, `.mp4`, `.webm`, etc.)
 * bypass variant processing verbatim.
 */
export const CONVERTIBLE_IMAGE_EXTENSIONS = Object.freeze(new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']));

const VARIANT_ETAG_VERSION = 'iv1';
const VARIANT_CACHE_CONTROL = 'private, max-age=86400, must-revalidate';

const MIME_BY_FORMAT = Object.freeze({
    webp: 'image/webp',
    jpeg: 'image/jpeg',
    png: 'image/png',
});

// downstream-limit(hardware): Cap concurrent native/WASM RGBA decode+encode workers at 4 to keep burst gallery loads from saturating CPU cores or exhausting mobile/container RAM.
const MAX_CONCURRENT_ENCODERS = Math.min(4, Math.max(1, os.availableParallelism()));

/** @type {Promise<{ Jimp: any, JimpMime: any, ResizeStrategy: any }> | null} */
let jimpDepsPromise = null;

/** @type {Promise<{ isAnimatedApng: (buf: Buffer) => boolean, isAnimatedWebP: (buf: Buffer) => boolean }> | null} */
let animationDetectorsPromise = null;

/** @type {Map<string, Promise<Buffer | null>>} */
const inFlightVariants = new Map();

let warnedNoWebpEncoder = false;

class AsyncSemaphore {
    /**
     * @param {number} capacity
     */
    constructor(capacity) {
        this.capacity = Math.max(1, capacity);
        this.active = 0;
        /** @type {Array<() => void>} */
        this.waiters = [];
    }

    /**
     * @returns {Promise<void>}
     */
    acquire() {
        if (this.active < this.capacity) {
            this.active += 1;
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            this.waiters.push(() => {
                this.active += 1;
                resolve();
            });
        });
    }

    release() {
        this.active = Math.max(0, this.active - 1);
        const next = this.waiters.shift();
        if (next) {
            next();
        }
    }
}

const encodeSemaphore = new AsyncSemaphore(MAX_CONCURRENT_ENCODERS);

async function loadAnimationDetectors() {
    if (!animationDetectorsPromise) {
        animationDetectorsPromise = import('../endpoints/image-metadata.js').then((mod) => ({
            isAnimatedApng: mod.isAnimatedApng,
            isAnimatedWebP: mod.isAnimatedWebP,
        })).catch((error) => {
            animationDetectorsPromise = null;
            throw error;
        });
    }
    return animationDetectorsPromise;
}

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

/**
 * Returns whether transparent on-the-fly image variant delivery is enabled.
 * @returns {boolean}
 */
export function isImageVariantsEnabled() {
    return Boolean(getConfigValue('thumbnails.imageVariants.enabled', true, 'boolean'));
}

/**
 * Returns the configured WebP quality clamped to the libwebp 1..100 integer range.
 * @returns {number}
 */
export function getWebpQuality() {
    const raw = Number(getConfigValue('thumbnails.imageVariants.webpQuality', 84, 'number'));
    const numeric = Number.isFinite(raw) ? Math.round(raw) : 84;
    // downstream-limit(protocol): WebP lossy encoder quality specification defines valid range as integer 1..100.
    return Math.min(100, Math.max(1, numeric));
}

/**
 * Returns the configured JPEG fallback quality clamped to the JFIF 1..100 integer range.
 * @returns {number}
 */
function getJpegVariantQuality() {
    const raw = Number(getConfigValue('thumbnails.quality', 95, 'number'));
    const numeric = Number.isFinite(raw) ? Math.round(raw) : 95;
    // downstream-limit(protocol): JPEG encoder quality specification defines valid range as integer 1..100.
    return Math.min(100, Math.max(1, numeric));
}

/**
 * Snaps a requested width to the smallest discrete bucket in `IMAGE_WIDTH_BUCKETS`
 * that is at least `requestedWidth` (clamped to the largest bucket when wider).
 * Returns `null` when no valid positive width is requested.
 * @param {unknown} requestedWidth
 * @returns {number | null}
 */
export function pickWidthBucket(requestedWidth) {
    if (requestedWidth === undefined || requestedWidth === null || requestedWidth === '') {
        return null;
    }
    if (Array.isArray(requestedWidth)) {
        return null;
    }
    const text = String(requestedWidth).trim();
    if (!/^\d+(?:\.\d+)?$/.test(text)) {
        return null;
    }
    const parsed = Number(text);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return null;
    }
    for (const bucket of IMAGE_WIDTH_BUCKETS) {
        if (parsed <= bucket) {
            return bucket;
        }
    }
    return IMAGE_WIDTH_BUCKETS[IMAGE_WIDTH_BUCKETS.length - 1];
}

/**
 * Parses an HTTP `Accept` header per RFC 9110 and returns true only when
 * `image/webp` is explicitly accepted with a non-zero quality factor.
 * Wildcard media ranges do not imply WebP support.
 * @param {string | string[] | undefined | null} acceptHeader
 * @returns {boolean}
 */
export function acceptsWebp(acceptHeader) {
    if (!acceptHeader) {
        return false;
    }
    const combined = Array.isArray(acceptHeader) ? acceptHeader.join(',') : String(acceptHeader);
    for (const rawPart of combined.split(',')) {
        const part = rawPart.trim();
        if (!part) continue;
        const segments = part.split(';').map(s => s.trim()).filter(Boolean);
        if (segments.length === 0) continue;
        if (segments[0].toLowerCase() !== 'image/webp') continue;

        let q = 1;
        for (let i = 1; i < segments.length; i++) {
            const match = /^q\s*=\s*([0-9.]+)$/i.exec(segments[i]);
            if (match) {
                const parsedQ = Number(match[1]);
                if (Number.isFinite(parsedQ)) {
                    q = parsedQ;
                }
            }
        }
        if (q > 0) {
            return true;
        }
    }
    return false;
}

/**
 * Builds a deterministic strong ETag for a negotiated image variant.
 * @param {object} params
 * @param {number} params.mtimeMs Source file modification timestamp in ms
 * @param {number} params.size Source file size in bytes
 * @param {number | null} params.widthBucket Snapped target width bucket or null for original width
 * @param {'webp' | 'jpeg' | 'png'} params.format Output format
 * @param {number} params.quality Encoder quality (0 for lossless PNG)
 * @param {string} [params.accountScope] Authenticated account scope discriminator
 * @returns {string}
 */
export function buildVariantEtag({ mtimeMs, size, widthBucket, format, quality, accountScope = '' }) {
    const parts = [
        VARIANT_ETAG_VERSION,
        String(mtimeMs),
        String(size),
        widthBucket === null || widthBucket === undefined ? 'orig' : String(widthBucket),
        String(format),
        format === 'png' ? '0' : String(quality),
    ];
    if (accountScope) {
        parts.push(String(accountScope));
    }
    const key = parts.join('|');
    const digest = crypto.createHash('sha256').update(key).digest('base64url');
    return `"${VARIANT_ETAG_VERSION}-${digest}"`;
}

/**
 * Checks whether an `If-None-Match` request header matches the given ETag
 * using RFC 9110 weak comparison.
 * @param {string | string[] | undefined} ifNoneMatchHeader
 * @param {string} etag
 * @returns {boolean}
 */
export function isIfNoneMatchHit(ifNoneMatchHeader, etag) {
    if (!ifNoneMatchHeader || !etag) {
        return false;
    }
    const stripWeak = (value) => value.trim().replace(/^W\//i, '');
    const expected = stripWeak(etag);
    const combined = Array.isArray(ifNoneMatchHeader)
        ? ifNoneMatchHeader.join(',')
        : String(ifNoneMatchHeader);
    for (const candidate of combined.split(',')) {
        const trimmed = candidate.trim();
        if (!trimmed) continue;
        if (trimmed === '*' || stripWeak(trimmed) === expected) {
            return true;
        }
    }
    return false;
}

/**
 * Appends `Accept` to the response `Vary` header without clobbering existing values.
 * @param {import('express').Response} res
 */
function appendVaryAccept(res) {
    if (typeof res.vary === 'function') {
        res.vary('Accept');
        return;
    }
    const existing = typeof res.getHeader === 'function' ? res.getHeader('Vary') : undefined;
    if (!existing) {
        res.setHeader('Vary', 'Accept');
        return;
    }
    const tokens = String(existing).split(',').map(v => v.trim()).filter(Boolean);
    if (!tokens.some(t => t.toLowerCase() === 'accept')) {
        res.setHeader('Vary', [...tokens, 'Accept'].join(', '));
    }
}

function warnMissingWebpEncoderOnce() {
    if (warnedNoWebpEncoder) return;
    warnedNoWebpEncoder = true;
    console.warn('[ImageVariants] Neither native image engine nor WASM WebP codec is available; serving original static image files.');
}

/**
 * Resolves the target format when a request qualifies for on-the-fly conversion.
 * @param {string} ext Lowercase file extension with leading dot
 * @param {boolean} wantsWebp Whether client explicitly accepts WebP
 * @returns {'webp' | 'jpeg' | 'png'}
 */
function resolveTargetFormat(ext, wantsWebp) {
    if (wantsWebp) {
        return 'webp';
    }
    if (ext === '.jpg' || ext === '.jpeg') {
        return 'jpeg';
    }
    return 'png';
}

/**
 * Returns whether at least one encoder backend can produce `targetFormat`.
 * @param {'webp' | 'jpeg' | 'png'} targetFormat
 * @param {Record<string, any> | null} nativeImage
 * @returns {boolean}
 */
function canEncodeFormat(targetFormat, nativeImage) {
    if (nativeImage) {
        return true;
    }
    if (targetFormat === 'webp') {
        return HAS_WASM;
    }
    return true;
}

/**
 * Probes dimensions and animation state for a loaded image buffer.
 * @param {Buffer} buffer
 * @param {string} ext Lowercase file extension with leading dot
 * @param {Record<string, any> | null} nativeImage
 * @returns {Promise<{ width: number, height: number, isAnimated: boolean } | null>}
 */
async function probeBuffer(buffer, ext, nativeImage) {
    if (ext === '.webp' || ext === '.png') {
        const { isAnimatedApng, isAnimatedWebP } = await loadAnimationDetectors();
        if (ext === '.webp' && isAnimatedWebP(buffer)) {
            return { width: 0, height: 0, isAnimated: true };
        }
        if (ext === '.png' && isAnimatedApng(buffer)) {
            return { width: 0, height: 0, isAnimated: true };
        }
    }

    if (nativeImage && sniffNativeImageFormat(buffer)) {
        const probed = nativeImage.probeImage(buffer);
        return {
            width: probed.width,
            height: probed.height,
            isAnimated: Boolean(probed.isAnimated),
        };
    }

    const dims = sizeOf(buffer);
    if (!dims || !dims.width || !dims.height) {
        return null;
    }
    return {
        width: dims.width,
        height: dims.height,
        isAnimated: dims.type === 'gif',
    };
}

/**
 * Encodes an image buffer to `format` (with optional exact resize) using native-core
 * first and falling back to Jimp/WASM when no native binding is loaded.
 * @param {Buffer} sourceBuffer
 * @param {object} options
 * @param {'webp' | 'jpeg' | 'png'} options.format
 * @param {number} options.quality
 * @param {{ width: number, height: number } | null} [options.resize=null]
 * @param {Record<string, any> | null} [options.nativeImage]
 * @returns {Promise<Buffer | null>} Encoded bytes, or null when no encoder backend exists for `format`
 */
export async function encodeImageBuffer(sourceBuffer, {
    format,
    quality,
    resize = null,
    nativeImage = getNativeImageEngine(),
}) {
    const pixelBudget = inspectImagePixelBudget(sourceBuffer, { nativeImage });
    if (pixelBudget.known && !pixelBudget.withinBudget) {
        console.warn(
            `[ImageVariants] Skipping ${format} encode: source dimensions ${pixelBudget.width}x${pixelBudget.height} `
            + `(${pixelBudget.pixels} pixels) exceed decode budget (${pixelBudget.maxPixels} pixels).`,
        );
        return null;
    }
    if (resize && resize.width > 0 && resize.height > 0) {
        const targetBudget = inspectImagePixelBudget(null, { dimensions: resize });
        if (targetBudget.known && !targetBudget.withinBudget) {
            console.warn(
                `[ImageVariants] Skipping ${format} encode: target dimensions ${resize.width}x${resize.height} `
                + `exceed decode budget (${targetBudget.maxPixels} pixels).`,
            );
            return null;
        }
    }

    const nativeFormat = nativeImage ? sniffNativeImageFormat(sourceBuffer) : null;
    if (nativeImage && nativeFormat) {
        /** @type {Record<string, any>} */
        const nativeOptions = {
            format,
            maxPixels: pixelBudget.maxPixels,
        };
        if (format === 'webp' || format === 'jpeg') {
            nativeOptions.quality = quality;
        }
        if (resize) {
            nativeOptions.resize = {
                width: resize.width,
                height: resize.height,
                mode: 'exact',
            };
        }
        const processed = await nativeImage.processImageAsync(sourceBuffer, nativeOptions);
        return processed.buffer;
    }

    if (format === 'webp' && !HAS_WASM) {
        warnMissingWebpEncoderOnce();
        return null;
    }

    const { Jimp, JimpMime, ResizeStrategy } = await loadJimpDeps();
    const image = await Jimp.read(sourceBuffer);
    if (resize) {
        image.resize({ w: resize.width, h: resize.height, mode: ResizeStrategy.BILINEAR });
    }
    if (format === 'webp') {
        return await image.getBuffer('image/webp', { quality });
    }
    if (format === 'jpeg') {
        return await image.getBuffer(JimpMime.jpeg, { quality, jpegColorSpace: 'ycbcr' });
    }
    return await image.getBuffer(JimpMime.png);
}

/**
 * Deduplicates concurrent identical variant encodes via single-flight keyed by
 * `flightKey` and gates actual encoding work through the concurrency semaphore.
 * @param {string} flightKey
 * @param {() => Promise<Buffer | null>} workFn
 * @returns {Promise<Buffer | null>}
 */
function runSingleFlightEncode(flightKey, workFn) {
    const existing = inFlightVariants.get(flightKey);
    if (existing) {
        return existing;
    }
    const promise = (async () => {
        await encodeSemaphore.acquire();
        try {
            return await workFn();
        } finally {
            encodeSemaphore.release();
        }
    })();

    inFlightVariants.set(flightKey, promise);
    promise.finally(() => {
        if (inFlightVariants.get(flightKey) === promise) {
            inFlightVariants.delete(flightKey);
        }
    });
    return promise;
}

/**
 * Transparent on-the-fly WebP negotiation and discrete width resizing middleware helper
 * for static user image routes. Never writes cache files to disk.
 *
 * Returns `true` if the response was fully handled (200 or 304); returns `false`
 * when the caller should serve the original file unchanged.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {object} context
 * @param {string} context.fullPath Absolute path to the source image on disk
 * @param {string} [context.relPath] Request-relative path for diagnostics
 * @param {string} [context.scope] Route scope (`'characters'` always passes through verbatim)
 * @returns {Promise<boolean>}
 */
export async function tryServeImageVariant(req, res, { fullPath, relPath = '', scope = '' }) {
    if (!isImageVariantsEnabled()) {
        return false;
    }
    if (scope === 'characters') {
        return false;
    }
    if (req.query?.original === '1') {
        return false;
    }
    if (String(res.getHeader('Cache-Control') || '').toLowerCase().includes('no-store')) {
        return false;
    }

    const ext = path.extname(fullPath || relPath).toLowerCase();
    if (!CONVERTIBLE_IMAGE_EXTENSIONS.has(ext)) {
        return false;
    }

    // Always advertise Vary: Accept on negotiable static images so proxies
    // never cross-serve WebP and original formats across different clients.
    appendVaryAccept(res);

    const wantsWebp = acceptsWebp(req.headers?.accept);
    const widthBucket = pickWidthBucket(req.query?.w);
    if (!wantsWebp && widthBucket === null) {
        return false;
    }

    // Already a static WebP with no resize requested: let static sendFile stream verbatim.
    if (widthBucket === null && ext === '.webp') {
        return false;
    }

    const targetFormat = resolveTargetFormat(ext, wantsWebp);
    const quality = targetFormat === 'webp'
        ? getWebpQuality()
        : (targetFormat === 'jpeg' ? getJpegVariantQuality() : 0);

    const nativeImage = getNativeImageEngine();
    if (!canEncodeFormat(targetFormat, nativeImage)) {
        warnMissingWebpEncoderOnce();
        return false;
    }

    let stat;
    try {
        stat = await fs.promises.stat(fullPath);
    } catch {
        return false;
    }
    if (!stat.isFile()) {
        return false;
    }

    const etag = buildVariantEtag({
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        widthBucket,
        format: targetFormat,
        quality,
        accountScope: getRequestAccountScope(req),
    });

    if (isIfNoneMatchHit(req.headers?.['if-none-match'], etag)) {
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', VARIANT_CACHE_CONTROL);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.status(304).end();
        return true;
    }

    const flightKey = `${fullPath}\0${etag}`;
    let encodedBuffer;
    try {
        encodedBuffer = await runSingleFlightEncode(flightKey, async () => {
            const sourceBuffer = await fs.promises.readFile(fullPath);
            const probed = await probeBuffer(sourceBuffer, ext, nativeImage);
            if (!probed || probed.isAnimated || probed.width <= 0 || probed.height <= 0) {
                return null;
            }
            const pixelBudget = inspectImagePixelBudget(sourceBuffer, { dimensions: probed });
            if (!pixelBudget.withinBudget) {
                console.warn(
                    `[ImageVariants] Skipping ${targetFormat} variant for "${relPath || fullPath}": `
                    + `${probed.width}x${probed.height} (${pixelBudget.pixels} pixels) exceeds decode budget (${pixelBudget.maxPixels} pixels).`,
                );
                return null;
            }

            const needsResize = widthBucket !== null && probed.width > widthBucket;
            // Never upscale beyond original width; pass through already-WebP originals when no resize is needed.
            if (!needsResize && ext === '.webp' && targetFormat === 'webp') {
                return null;
            }
            if (!needsResize && !wantsWebp) {
                return null;
            }

            const resize = needsResize
                ? {
                    width: widthBucket,
                    height: Math.max(1, Math.round(probed.height * (widthBucket / probed.width))),
                }
                : null;

            return await encodeImageBuffer(sourceBuffer, {
                format: targetFormat,
                quality,
                resize,
                nativeImage,
            });
        });
    } catch (error) {
        console.error(`[ImageVariants] Failed to generate ${targetFormat} variant for "${relPath || fullPath}":`, error);
        return false;
    }

    if (!encodedBuffer || encodedBuffer.length === 0) {
        return false;
    }

    res.setHeader('Content-Type', MIME_BY_FORMAT[targetFormat]);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', VARIANT_CACHE_CONTROL);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', String(encodedBuffer.length));
    if (req.method === 'HEAD') {
        res.status(200).end();
        return true;
    }
    res.status(200).send(encodedBuffer);
    return true;
}

/**
 * Serves a cached thumbnail file as WebP (either streaming verbatim when the cached
 * thumbnail is already WebP, or transcoding the small cached thumbnail in memory with
 * ETag/304 validation and single-flight deduplication).
 *
 * Returns `true` when the response was sent, or `false` to fall back to sending the
 * existing cached thumbnail file directly.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string} cachedThumbPath
 * @param {object} [options]
 * @param {number} [options.quality]
 * @returns {Promise<boolean>}
 */
export async function tryServeCachedThumbnailWebp(req, res, cachedThumbPath, { quality = getWebpQuality() } = {}) {
    let stat;
    try {
        stat = await fs.promises.stat(cachedThumbPath);
    } catch {
        return false;
    }
    if (!stat.isFile()) {
        return false;
    }

    const etag = buildVariantEtag({
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        widthBucket: null,
        format: 'webp',
        quality,
        accountScope: getRequestAccountScope(req),
    });

    if (isIfNoneMatchHit(req.headers?.['if-none-match'], etag)) {
        res.setHeader('ETag', etag);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.status(304).end();
        return true;
    }

    const nativeImage = getNativeImageEngine();
    const flightKey = `thumb\0${cachedThumbPath}\0${etag}`;
    let webpBuffer;
    try {
        webpBuffer = await runSingleFlightEncode(flightKey, async () => {
            const cachedBytes = await fs.promises.readFile(cachedThumbPath);
            if (sniffNativeImageFormat(cachedBytes) === 'webp') {
                return cachedBytes;
            }
            if (!canEncodeFormat('webp', nativeImage)) {
                warnMissingWebpEncoderOnce();
                return null;
            }
            return await encodeImageBuffer(cachedBytes, {
                format: 'webp',
                quality,
                resize: null,
                nativeImage,
            });
        });
    } catch (error) {
        console.error(`[ImageVariants] Failed to serve WebP thumbnail for "${cachedThumbPath}":`, error);
        return false;
    }

    if (!webpBuffer || webpBuffer.length === 0) {
        return false;
    }

    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('ETag', etag);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', String(webpBuffer.length));
    if (req.method === 'HEAD') {
        res.status(200).end();
        return true;
    }
    res.status(200).send(webpBuffer);
    return true;
}

/**
 * Sniffs whether a file on disk begins with a RIFF/WEBP header without reading
 * the full file. Used to emit an accurate `Content-Type: image/webp` when cached
 * thumbnails store WebP bytes under their original image filename.
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
export async function isFileWebpMagic(filePath) {
    let handle;
    try {
        handle = await fs.promises.open(filePath, 'r');
        const header = Buffer.alloc(12);
        const { bytesRead } = await handle.read(header, 0, 12, 0);
        return bytesRead === 12 && sniffNativeImageFormat(header) === 'webp';
    } catch {
        return false;
    } finally {
        if (handle) {
            await handle.close();
        }
    }
}
