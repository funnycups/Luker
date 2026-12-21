// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import '../../../fetch-patch.js';
import { createDispatchHttpError } from '../../context.js';
import { SECRET_KEYS } from '../../../secrets/manager.js';
import { Jimp, JimpMime } from '../../../jimp.js';
import { loadInlineMediaInput, loadReferenceInputs } from '../../../media-input-loader.js';
import { extractImageMeta } from '../../../request-inspector.js';
import { extractFileFromZipBuffer, trimTrailingSlash } from '../../../util.js';
import { handleSdDispatchError, resolveSdApiUrl, resolveSdSecret } from './sd-auth.js';

const DEFAULT_API_NOVELAI = 'https://api.novelai.net';
const DEFAULT_IMAGE_NOVELAI = 'https://image.novelai.net';

const REFERENCE_PIXEL_COUNT = 1011712; // 832 * 1216
const SIGMA_MAGIC_NUMBER = 19;
const SIGMA_MAGIC_NUMBER_V4_5 = 58;

const V5_MEDIUM_STEPS = 14;
const V5_MEDIUM_SAMPLER = 'k_euler_ancestral';

// downstream-limit(protocol): NovelAI image API rejects requests with more than 16 director_reference entries
const MAX_NOVEL_PRECISE_REFERENCES = 16;
// downstream-limit(protocol): NovelAI image API accepts at most 16 reference_image_multiple entries
const MAX_NOVEL_VIBE_REFERENCES = 16;

const DIRECTOR_TARGET_SIZES = Object.freeze([
    { width: 1024, height: 1536 },
    { width: 1472, height: 1472 },
    { width: 1536, height: 1024 },
]);

function buildDirectorV5Buckets() {
    const portrait = [];
    for (let height = 4096; height >= 1024; height -= 64) {
        const width = Math.floor(1048576 / (height * 64)) * 64;
        portrait.push(Object.freeze({ width, height }));
    }
    const landscape = portrait
        .slice(0, -1)
        .reverse()
        .map(b => Object.freeze({ width: b.height, height: b.width }));
    return Object.freeze([...portrait, ...landscape]);
}

const DIRECTOR_V5_BUCKETS = buildDirectorV5Buckets();

const V45_PRECISE_CAPTIONS = Object.freeze(new Set([
    'character',
    'style',
    'character&style',
]));

const V5_PRECISE_CAPTIONS = Object.freeze(new Set([
    'character',
    'style',
    'character&style',
    'costume',
    'character_mainoutfit',
    'character&style_anyoutfit',
    'delta',
]));

const V5_ONLY_CAPTIONS = Object.freeze(new Set([
    'outfit',
    'costume',
    'character_mainoutfit',
    'character&style_anyoutfit',
]));

const IMAGE_CACHE_SECRET = crypto.randomBytes(32);

const VIBE_MODEL_KEY_ALIASES = Object.freeze({
    'v4-5full': 'nai-diffusion-4-5-full',
    'v4-5curated': 'nai-diffusion-4-5-curated',
    'v4full': 'nai-diffusion-4-full',
    'v4curated': 'nai-diffusion-4-curated-preview',
    'v3': 'nai-diffusion-3',
    'furry3': 'nai-diffusion-furry-3',
});

function calculateSkipCfgAboveSigma(width, height, modelName) {
    const magicConstant = String(modelName || '').includes('nai-diffusion-4-5')
        ? SIGMA_MAGIC_NUMBER_V4_5
        : SIGMA_MAGIC_NUMBER;
    const pixelCount = width * height;
    const ratio = pixelCount / REFERENCE_PIXEL_COUNT;
    return Math.pow(ratio, 0.5) * magicConstant;
}

function isNovelV5Model(model) {
    return /^nai-diffusion-5\b/i.test(String(model || '').trim());
}

function isNovelV5MediumModel(model) {
    return /^nai-diffusion-5-full-medium\b/i.test(String(model || '').trim());
}

function isNovelV5PreciseModel(model) {
    const normalized = String(model || '').trim();
    return isNovelV5Model(normalized)
        && !isNovelV5MediumModel(normalized)
        && !/-inpainting$/i.test(normalized);
}

function isNovelV45Model(model) {
    return /^nai-diffusion-4-5\b/i.test(String(model || '').trim());
}

function isNovelV4Model(model) {
    return /^nai-diffusion-4\b/i.test(String(model || '').trim());
}

function isNovelV4OrLaterModel(model) {
    return isNovelV4Model(model) || isNovelV5Model(model);
}

function isNovelV3Model(model) {
    return /^nai-diffusion-(?:furry-)?3\b/i.test(String(model || '').trim());
}

function supportsNovelPreciseReferences(model) {
    return isNovelV45Model(model) || isNovelV5PreciseModel(model);
}

function supportsNovelVibeTransfer(model) {
    return isNovelV3Model(model) || isNovelV4Model(model);
}

function assertPreciseReferenceSupported(model) {
    if (supportsNovelPreciseReferences(model)) {
        return;
    }
    if (isNovelV5MediumModel(model)) {
        throw createDispatchHttpError(`NovelAI model "${model}" does not support Precise Reference. Switch to nai-diffusion-5-full or nai-diffusion-5-curated.`, 400);
    }
    throw createDispatchHttpError(`NovelAI model "${model}" does not support character or precise references. Switch to a V4.5 or V5 Full/Curated model.`, 400);
}

function isPngBuffer(buf) {
    return Buffer.isBuffer(buf)
        && buf.length >= 8
        && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
        && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
}

function isDirectImageBuffer(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 4) {
        return false;
    }
    if (isPngBuffer(buf)) {
        return true;
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return true;
    }
    if (
        buf.length >= 12
        && buf.subarray(0, 4).toString('ascii') === 'RIFF'
        && buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
        return true;
    }
    return false;
}

function sanitizeCacheModelKey(model) {
    return String(model || 'unknown').toLowerCase().replace(/[^a-z0-9_-]+/g, '_');
}

function getVibeCacheDir(directories) {
    const root = directories?.root;
    if (!root) {
        return null;
    }
    return path.join(root, 'thumbnails', '_nai_vibes');
}

function getVibeCachePath(directories, fileSha256, model) {
    const cacheDir = getVibeCacheDir(directories);
    if (!cacheDir) {
        return null;
    }
    return path.join(cacheDir, `${fileSha256}_${sanitizeCacheModelKey(model)}.json`);
}

function readCachedVibeEncoding(directories, fileSha256, model) {
    const cachePath = getVibeCachePath(directories, fileSha256, model);
    if (!cachePath || !fs.existsSync(cachePath)) {
        return null;
    }
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    return typeof raw?.encoding === 'string' && raw.encoding ? raw.encoding : null;
}

function writeCachedVibeEncoding(directories, fileSha256, model, encoding) {
    const cachePath = getVibeCachePath(directories, fileSha256, model);
    if (!cachePath) {
        return;
    }
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    writeFileAtomicSync(cachePath, JSON.stringify({
        sha256: fileSha256,
        model,
        encoding,
        updatedAt: Date.now(),
    }), 'utf8');
}

function blitBilinearRgba(srcData, srcW, srcH, dstData, dstW, offsetX, offsetY, targetW, targetH) {
    if (srcW === targetW && srcH === targetH) {
        const rowBytes = srcW * 4;
        for (let y = 0; y < targetH; y++) {
            const srcStart = y * rowBytes;
            const dstStart = ((offsetY + y) * dstW + offsetX) * 4;
            dstData.set(srcData.subarray(srcStart, srcStart + rowBytes), dstStart);
        }
        return;
    }

    const { floor, ceil, min, round } = Math;
    const maxSrcX = srcW - 1;
    const maxSrcY = srcH - 1;

    const x0Arr = new Int32Array(targetW);
    const x1Arr = new Int32Array(targetW);
    const wxArr = new Float64Array(targetW);
    for (let j = 0; j < targetW; j++) {
        const sx = (j * srcW) / targetW;
        const x0 = floor(sx);
        const x1 = min(ceil(sx), maxSrcX);
        x0Arr[j] = x0 * 4;
        x1Arr[j] = x1 * 4;
        wxArr[j] = x0 === x1 ? 0 : sx - x0;
    }

    const srcRowStride = srcW * 4;
    for (let i = 0; i < targetH; i++) {
        const sy = (i * srcH) / targetH;
        const y0 = floor(sy);
        const y1 = min(ceil(sy), maxSrcY);
        const wy = y0 === y1 ? 0 : sy - y0;
        const invWy = 1 - wy;
        const row0 = y0 * srcRowStride;
        const row1 = y1 * srcRowStride;
        let dstPos = ((offsetY + i) * dstW + offsetX) * 4;

        for (let j = 0; j < targetW; j++) {
            const c0 = x0Arr[j];
            const c1 = x1Arr[j];
            const wx = wxArr[j];
            const invWx = 1 - wx;

            const p00 = row0 + c0;
            const p10 = row0 + c1;
            const p01 = row1 + c0;
            const p11 = row1 + c1;

            const w00 = invWx * invWy;
            const w10 = wx * invWy;
            const w01 = invWx * wy;
            const w11 = wx * wy;

            dstData[dstPos] = round(srcData[p00] * w00 + srcData[p10] * w10 + srcData[p01] * w01 + srcData[p11] * w11);
            dstData[dstPos + 1] = round(srcData[p00 + 1] * w00 + srcData[p10 + 1] * w10 + srcData[p01 + 1] * w01 + srcData[p11 + 1] * w11);
            dstData[dstPos + 2] = round(srcData[p00 + 2] * w00 + srcData[p10 + 2] * w10 + srcData[p01 + 2] * w01 + srcData[p11 + 2] * w11);
            dstData[dstPos + 3] = round(srcData[p00 + 3] * w00 + srcData[p10 + 3] * w10 + srcData[p01 + 3] * w01 + srcData[p11 + 3] * w11);
            dstPos += 4;
        }
    }
}

function cropResizeBilinearRgba(srcData, srcW, srcH, srcX0, srcY0, srcSpanW, srcSpanH, dstData, targetW, targetH) {
    const { floor, max, min, round } = Math;
    const maxSrcX = srcW - 1;
    const maxSrcY = srcH - 1;

    const x0Arr = new Int32Array(targetW);
    const x1Arr = new Int32Array(targetW);
    const wxArr = new Float64Array(targetW);
    for (let j = 0; j < targetW; j++) {
        const rawX = srcX0 + ((j + 0.5) * srcSpanW) / targetW - 0.5;
        const clampedX = max(0, min(maxSrcX, rawX));
        const x0 = floor(clampedX);
        const x1 = min(x0 + 1, maxSrcX);
        x0Arr[j] = x0 * 4;
        x1Arr[j] = x1 * 4;
        wxArr[j] = x0 === x1 ? 0 : clampedX - x0;
    }

    const srcRowStride = srcW * 4;
    let dstPos = 0;
    for (let i = 0; i < targetH; i++) {
        const rawY = srcY0 + ((i + 0.5) * srcSpanH) / targetH - 0.5;
        const clampedY = max(0, min(maxSrcY, rawY));
        const y0 = floor(clampedY);
        const y1 = min(y0 + 1, maxSrcY);
        const wy = y0 === y1 ? 0 : clampedY - y0;
        const invWy = 1 - wy;
        const row0 = y0 * srcRowStride;
        const row1 = y1 * srcRowStride;

        for (let j = 0; j < targetW; j++) {
            const c0 = x0Arr[j];
            const c1 = x1Arr[j];
            const wx = wxArr[j];
            const invWx = 1 - wx;

            const p00 = row0 + c0;
            const p10 = row0 + c1;
            const p01 = row1 + c0;
            const p11 = row1 + c1;

            const w00 = invWx * invWy;
            const w10 = wx * invWy;
            const w01 = invWx * wy;
            const w11 = wx * wy;

            dstData[dstPos] = round(srcData[p00] * w00 + srcData[p10] * w10 + srcData[p01] * w01 + srcData[p11] * w11);
            dstData[dstPos + 1] = round(srcData[p00 + 1] * w00 + srcData[p10 + 1] * w10 + srcData[p01 + 1] * w01 + srcData[p11 + 1] * w11);
            dstData[dstPos + 2] = round(srcData[p00 + 2] * w00 + srcData[p10 + 2] * w10 + srcData[p01 + 2] * w01 + srcData[p11 + 2] * w11);
            dstData[dstPos + 3] = round(srcData[p00 + 3] * w00 + srcData[p10 + 3] * w10 + srcData[p01 + 3] * w01 + srcData[p11 + 3] * w11);
            dstPos += 4;
        }
    }
}

export async function padImageForNovelDirectorRef(buffer) {
    const image = await Jimp.read(Buffer.from(buffer));
    const origW = Math.max(1, image.bitmap.width);
    const origH = Math.max(1, image.bitmap.height);
    const origRatio = origW / origH;

    let bestBucket = DIRECTOR_TARGET_SIZES[0];
    let bestDist = Infinity;
    for (const bucket of DIRECTOR_TARGET_SIZES) {
        const dist = Math.abs(Math.log(origRatio / (bucket.width / bucket.height)));
        if (dist < bestDist) {
            bestDist = dist;
            bestBucket = bucket;
        }
    }

    const scale = Math.min(bestBucket.width / origW, bestBucket.height / origH);
    const scaledW = Math.max(1, Math.round(origW * scale));
    const scaledH = Math.max(1, Math.round(origH * scale));

    const canvas = new Jimp({ width: bestBucket.width, height: bestBucket.height, color: 0x000000ff });
    const offsetX = Math.floor((bestBucket.width - scaledW) / 2);
    const offsetY = Math.floor((bestBucket.height - scaledH) / 2);
    blitBilinearRgba(
        image.bitmap.data,
        origW,
        origH,
        canvas.bitmap.data,
        bestBucket.width,
        offsetX,
        offsetY,
        scaledW,
        scaledH,
    );

    const pngBuf = await canvas.getBuffer(JimpMime.png);
    return Buffer.from(pngBuf).toString('base64');
}

export async function bucketImageForNovelV5DirectorRef(buffer) {
    const rawBuf = Buffer.from(buffer);
    const image = await Jimp.read(rawBuf);
    const origW = Math.max(1, image.bitmap.width);
    const origH = Math.max(1, image.bitmap.height);
    const logRatio = Math.log(origW / origH);

    let bestBucket = DIRECTOR_V5_BUCKETS[0];
    let bestDist = Infinity;
    for (const bucket of DIRECTOR_V5_BUCKETS) {
        const dist = Math.abs(logRatio - Math.log(bucket.width / bucket.height));
        if (dist < bestDist) {
            bestDist = dist;
            bestBucket = bucket;
        }
    }

    if (origW === bestBucket.width && origH === bestBucket.height && isPngBuffer(rawBuf)) {
        return rawBuf.toString('base64');
    }

    const scale = Math.max(bestBucket.width / origW, bestBucket.height / origH);
    const scaledW = Math.max(Math.floor(origW * scale + 0.5), bestBucket.width);
    const scaledH = Math.max(Math.floor(origH * scale + 0.5), bestBucket.height);
    const cropLeft = Math.floor((scaledW - bestBucket.width) / 2);
    const cropTop = Math.floor((scaledH - bestBucket.height) / 2);

    const srcX0 = (cropLeft * origW) / scaledW;
    const srcY0 = (cropTop * origH) / scaledH;
    const srcSpanW = (bestBucket.width * origW) / scaledW;
    const srcSpanH = (bestBucket.height * origH) / scaledH;

    const canvas = new Jimp({ width: bestBucket.width, height: bestBucket.height, color: 0x00000000 });
    cropResizeBilinearRgba(
        image.bitmap.data,
        origW,
        origH,
        srcX0,
        srcY0,
        srcSpanW,
        srcSpanH,
        canvas.bitmap.data,
        bestBucket.width,
        bestBucket.height,
    );

    const pngBuf = await canvas.getBuffer(JimpMime.png);
    return Buffer.from(pngBuf).toString('base64');
}

function resolvePreciseCaption(ref, { isV5, model }) {
    const explicit = String(ref.referenceType || '').trim().toLowerCase();
    let kind = explicit;
    if (!kind) {
        if (ref.role === 'outfit') {
            kind = 'outfit';
        } else if (ref.role === 'style') {
            kind = 'style';
        } else {
            kind = ref.styleAware ? 'character&style' : 'character';
        }
    }

    if (!isV5) {
        if (V5_ONLY_CAPTIONS.has(kind)) {
            throw createDispatchHttpError(`NovelAI model "${model}" does not support outfit or V5 outfit-preference references. Switch to a V5 Full or V5 Curated model.`, 400);
        }
        if (!V45_PRECISE_CAPTIONS.has(kind)) {
            throw createDispatchHttpError(`Unsupported NovelAI Precise Reference type "${kind}" for model "${model}".`, 400);
        }
        return kind;
    }

    if (kind === 'outfit' || kind === 'costume') {
        return 'costume';
    }
    if (kind === 'character') {
        return ref.preferSameOutfit ? 'character_mainoutfit' : 'character';
    }
    if (kind === 'character&style') {
        return ref.preferSameOutfit ? 'character&style' : 'character&style_anyoutfit';
    }
    if (V5_PRECISE_CAPTIONS.has(kind)) {
        return kind;
    }
    throw createDispatchHttpError(`Unsupported NovelAI Precise Reference type "${kind}" for model "${model}".`, 400);
}

function normalizeRawPreciseCaption(rawDesc, { isV5, model, index }) {
    const rawCaption = typeof rawDesc === 'string'
        ? rawDesc
        : rawDesc?.caption?.base_caption;
    const normalized = String(rawCaption ?? 'character').trim().toLowerCase();

    if (!isV5) {
        if (V5_ONLY_CAPTIONS.has(normalized)) {
            throw createDispatchHttpError(`NovelAI model "${model}" does not support outfit or V5 outfit-preference description "${normalized}" at director_reference_descriptions[${index}]. Switch to a V5 Full or V5 Curated model.`, 400);
        }
        if (!V45_PRECISE_CAPTIONS.has(normalized)) {
            throw createDispatchHttpError(`Unsupported director_reference_descriptions[${index}] base_caption "${normalized}" for model "${model}".`, 400);
        }
        return normalized;
    }

    const mapped = normalized === 'outfit' ? 'costume' : normalized;
    if (!V5_PRECISE_CAPTIONS.has(mapped)) {
        throw createDispatchHttpError(`Unsupported director_reference_descriptions[${index}] base_caption "${normalized}" for model "${model}".`, 400);
    }
    return mapped;
}

async function normalizeRawDirectorReferences(rawParams, { isV5, model }) {
    const rawImages = rawParams.director_reference_images;
    if (!Array.isArray(rawImages)) {
        throw createDispatchHttpError('parameters.director_reference_images must be an array.', 400);
    }
    assertPreciseReferenceSupported(model);
    if (rawImages.length > MAX_NOVEL_PRECISE_REFERENCES) {
        throw createDispatchHttpError(`NovelAI supports at most ${MAX_NOVEL_PRECISE_REFERENCES} precise references; received ${rawImages.length}.`, 400);
    }

    const parallelFields = [
        'director_reference_descriptions',
        'director_reference_strength_values',
        'director_reference_secondary_strength_values',
        'director_reference_information_extracted',
    ];
    for (const field of parallelFields) {
        const arr = rawParams[field];
        if (arr === undefined || arr === null) {
            continue;
        }
        if (!Array.isArray(arr) || arr.length !== rawImages.length) {
            throw createDispatchHttpError(`parameters.${field} length must match parameters.director_reference_images (${rawImages.length}).`, 400);
        }
    }

    const preparedImages = [];
    const descriptions = [];
    const infoExtracted = [];
    const strengths = [];
    const secondaryStrengths = [];
    const defaultStrength = isV5 ? 1 : 0.6;

    for (let i = 0; i < rawImages.length; i++) {
        const media = loadInlineMediaInput(rawImages[i]);
        const prepared = isV5
            ? await bucketImageForNovelV5DirectorRef(media.buffer)
            : await padImageForNovelDirectorRef(media.buffer);
        preparedImages.push(prepared);

        const rawDesc = rawParams.director_reference_descriptions?.[i];
        const baseCaption = normalizeRawPreciseCaption(rawDesc, { isV5, model, index: i });
        const charCaptions = Array.isArray(rawDesc?.caption?.char_captions) ? rawDesc.caption.char_captions : [];
        descriptions.push({
            caption: {
                base_caption: baseCaption,
                char_captions: charCaptions,
            },
            legacy_uc: Boolean(rawDesc?.legacy_uc ?? false),
        });

        const rawInfo = rawParams.director_reference_information_extracted?.[i];
        const infoVal = rawInfo === undefined || rawInfo === null ? 1 : Number(rawInfo);
        if (!Number.isFinite(infoVal) || infoVal < 0 || infoVal > 1) {
            throw createDispatchHttpError(`Invalid parameters.director_reference_information_extracted[${i}]: ${rawInfo}`, 400);
        }
        infoExtracted.push(infoVal);

        const rawStrength = rawParams.director_reference_strength_values?.[i];
        const strengthVal = rawStrength === undefined || rawStrength === null ? defaultStrength : Number(rawStrength);
        if (!Number.isFinite(strengthVal)) {
            throw createDispatchHttpError(`Invalid parameters.director_reference_strength_values[${i}]: ${rawStrength}`, 400);
        }
        strengths.push(Number(strengthVal.toFixed(4)));

        const rawSecondary = rawParams.director_reference_secondary_strength_values?.[i];
        const secondaryVal = rawSecondary === undefined || rawSecondary === null ? 0 : Number(rawSecondary);
        if (!Number.isFinite(secondaryVal)) {
            throw createDispatchHttpError(`Invalid parameters.director_reference_secondary_strength_values[${i}]: ${rawSecondary}`, 400);
        }
        secondaryStrengths.push(Number(secondaryVal.toFixed(4)));
    }

    return {
        director_reference_images: preparedImages,
        director_reference_descriptions: descriptions,
        director_reference_information_extracted: infoExtracted,
        director_reference_strength_values: strengths,
        director_reference_secondary_strength_values: secondaryStrengths,
    };
}

function computeImageCacheKey(base64Str) {
    return crypto.createHmac('sha256', IMAGE_CACHE_SECRET).update(base64Str, 'utf8').digest('hex');
}

function buildMultipartBody(requestData, imageParts) {
    const boundary = `----LukerFormBoundary${crypto.randomBytes(12).toString('hex')}`;
    const chunks = [];

    for (const [partName, rawBytes] of imageParts) {
        chunks.push(Buffer.from(
            `--${boundary}\r\n`
            + `Content-Disposition: form-data; name="${partName}"; filename="blob"\r\n`
            + 'Content-Type: image/png\r\n\r\n',
            'utf8',
        ));
        chunks.push(rawBytes);
        chunks.push(Buffer.from('\r\n', 'utf8'));
    }

    const requestJson = Buffer.from(JSON.stringify(requestData), 'utf8');
    chunks.push(Buffer.from(
        `--${boundary}\r\n`
        + 'Content-Disposition: form-data; name="request"; filename="blob"\r\n'
        + 'Content-Type: application/json\r\n\r\n',
        'utf8',
    ));
    chunks.push(requestJson);
    chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));

    return {
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: Buffer.concat(chunks),
    };
}

/**
 * Encodes a NovelAI generation payload into HTTP headers + body according to the upstream wire protocol.
 * For params_version >= 4 requests carrying image inputs, uses the official multipart/form-data layout
 * with binary image parts and `*_cached` / `*_cache_secret_key` references.
 *
 * @param {Record<string, any>} payload
 * @returns {{ headers: Record<string, string>, body: string | Buffer }}
 */
export function encodeNovelUpstreamRequest(payload) {
    const params = payload?.parameters;
    const isV4Wire = Number(params?.params_version) >= 4;
    const hasMultipartImages = Boolean(
        isV4Wire && (
            (Array.isArray(params?.director_reference_images) && params.director_reference_images.length > 0)
            || (typeof params?.image === 'string' && params.image.length > 0)
            || (typeof params?.mask === 'string' && params.mask.length > 0)
            || (typeof params?.reference_image === 'string' && params.reference_image.length > 0)
        ),
    );

    if (!hasMultipartImages) {
        return {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        };
    }

    const nextParams = { ...params };
    const partNameByBase64 = new Map();
    const imageParts = [];

    const registerPart = (base64Str, suggestedName) => {
        const existing = partNameByBase64.get(base64Str);
        if (existing) {
            return existing;
        }
        partNameByBase64.set(base64Str, suggestedName);
        imageParts.push([suggestedName, Buffer.from(base64Str, 'base64')]);
        return suggestedName;
    };

    for (const key of ['image', 'mask', 'reference_image']) {
        const val = nextParams[key];
        if (typeof val === 'string' && val.length > 0) {
            nextParams[key] = registerPart(val, key);
            nextParams[`${key}_cache_secret_key`] = computeImageCacheKey(val);
        }
    }

    for (const [key, prefix] of [
        ['reference_image_multiple', 'ref_multiple_'],
        ['director_reference_images', 'director_ref_'],
    ]) {
        const values = nextParams[key];
        if (Array.isArray(values) && values.length > 0) {
            delete nextParams[key];
            nextParams[`${key}_cached`] = values.map((b64, index) => ({
                cache_secret_key: computeImageCacheKey(b64),
                data: registerPart(b64, `${prefix}${index}`),
            }));
        }
    }

    const requestData = {
        ...payload,
        parameters: nextParams,
    };
    return buildMultipartBody(requestData, imageParts);
}

async function resolveStyleVibeEncoding({ directories, ref, model, fetchFn, key, imageBaseUrl, signal }) {
    if (isNovelV3Model(model)) {
        return ref.base64;
    }
    if (!supportsNovelVibeTransfer(model)) {
        throw createDispatchHttpError(`NovelAI model "${model}" does not support style/vibe references.`, 400);
    }

    const fileSha256 = ref.sha256 || crypto.createHash('sha256').update(ref.buffer).digest('hex');
    const cached = readCachedVibeEncoding(directories, fileSha256, model);
    if (cached) {
        return cached;
    }

    const encodeUrl = `${trimTrailingSlash(imageBaseUrl || DEFAULT_IMAGE_NOVELAI)}/ai/encode-vibe`;
    const response = await fetchFn(encodeUrl, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${key}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            image: ref.base64,
            information_extracted: ref.informationExtracted ?? 1,
            model,
        }),
        signal,
    });

    if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(`NovelAI encode-vibe failed (${response.status}): ${errText}`);
    }

    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    let encoding = '';
    if (contentType.includes('application/json')) {
        const json = await response.json();
        encoding = String(json?.encoding || '');
    } else {
        const bytes = Buffer.from(await response.arrayBuffer());
        encoding = bytes.toString('base64');
    }

    if (!encoding) {
        throw new Error('NovelAI encode-vibe returned an empty encoding.');
    }

    writeCachedVibeEncoding(directories, fileSha256, model, encoding);
    return encoding;
}

export async function importNovelVibeFile({ directories, fileName, content }) {
    if (!directories?.userImages) {
        throw new Error('User images directory is unavailable.');
    }
    let parsed;
    try {
        parsed = typeof content === 'string' ? JSON.parse(content) : content;
    } catch (err) {
        throw new Error(`Invalid .naiv4vibe JSON file: ${err.message}`);
    }

    if (!parsed || typeof parsed !== 'object') {
        throw new Error('Invalid .naiv4vibe payload.');
    }

    const extractedByModel = new Map();
    if (parsed.encodings && typeof parsed.encodings === 'object') {
        for (const [rawModelKey, group] of Object.entries(parsed.encodings)) {
            const canonicalModel = VIBE_MODEL_KEY_ALIASES[rawModelKey] || rawModelKey;
            if (typeof group === 'string' && group) {
                extractedByModel.set(canonicalModel, group);
            } else if (group && typeof group === 'object') {
                const firstEntry = Object.values(group).find(v => typeof v?.encoding === 'string' && v.encoding);
                if (firstEntry) {
                    extractedByModel.set(canonicalModel, firstEntry.encoding);
                }
            }
        }
    } else if (typeof parsed.encoding === 'string' && parsed.encoding) {
        const canonicalModel = VIBE_MODEL_KEY_ALIASES[parsed.model] || parsed.model || 'nai-diffusion-4-5-full';
        extractedByModel.set(canonicalModel, parsed.encoding);
    }

    if (extractedByModel.size === 0) {
        throw new Error('No vibe encodings found in .naiv4vibe file.');
    }

    let previewBuffer = null;
    const rawPreview = parsed.image || parsed.thumbnail || '';
    if (typeof rawPreview === 'string' && rawPreview.trim()) {
        const b64 = rawPreview.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim();
        try {
            const decoded = Buffer.from(b64, 'base64');
            await Jimp.read(decoded);
            previewBuffer = decoded;
        } catch {
            previewBuffer = null;
        }
    }

    if (!previewBuffer) {
        // Embed a deterministic hash of the vibe payload into pixel colors so each distinct .naiv4vibe has a unique SHA-256.
        const digest = crypto.createHash('sha256').update(JSON.stringify([...extractedByModel.entries()])).digest();
        const swatch = new Jimp({ width: 64, height: 64, color: 0x222634ff });
        for (let i = 0; i < 32; i++) {
            const r = digest[i % digest.length];
            const g = digest[(i + 7) % digest.length];
            const b = digest[(i + 13) % digest.length];
            const rgba = ((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0;
            swatch.setPixelColor(rgba, i, 0);
        }
        previewBuffer = Buffer.from(await swatch.getBuffer(JimpMime.png));
    }

    const fileSha256 = crypto.createHash('sha256').update(previewBuffer).digest('hex');
    const baseStem = sanitize(path.basename(String(fileName || 'vibe'), '.naiv4vibe')).replace(/[^a-zA-Z0-9_-]+/g, '_') || 'vibe';
    const outFileName = `${baseStem}_${fileSha256.slice(0, 12)}.png`;
    const styleDir = path.join(directories.userImages, '_style_references');
    fs.mkdirSync(styleDir, { recursive: true });
    writeFileAtomicSync(path.join(styleDir, outFileName), previewBuffer);

    for (const [modelName, encoding] of extractedByModel.entries()) {
        writeCachedVibeEncoding(directories, fileSha256, modelName, encoding);
    }

    const strength = Number(parsed?.importInfo?.strength);
    return {
        imagePath: `/user/images/_style_references/${outFileName}`,
        strength: Number.isFinite(strength) ? strength : 0.6,
        models: [...extractedByModel.keys()],
    };
}

export async function buildNovelGenerationPayload({
    directories,
    body,
    fetchFn,
    key,
    imageBaseUrl,
    signal,
}) {
    const rawParams = body.parameters && typeof body.parameters === 'object' ? body.parameters : null;
    const model = String(body.model ?? 'nai-diffusion-4-5-full').trim();
    const prompt = String(body.prompt ?? body.input ?? '');
    const negativePrompt = String(body.negative_prompt ?? rawParams?.negative_prompt ?? '');
    const width = Number(body.width ?? rawParams?.width ?? 832);
    const height = Number(body.height ?? rawParams?.height ?? 1216);
    const rawSeed = body.seed ?? rawParams?.seed;
    const seed = Number(rawSeed) >= 0 ? Number(rawSeed) : Math.floor(Math.random() * 9999999999);
    const isV5 = isNovelV5Model(model);
    const isV5Medium = isNovelV5MediumModel(model);
    const isV4Plus = isNovelV4OrLaterModel(model);

    const loadedRefs = await loadReferenceInputs(directories, body.references);
    const sourceRefs = [];
    const preciseRefs = [];
    const styleVibeRefs = [];

    for (const ref of loadedRefs) {
        if (ref.role === 'source') {
            sourceRefs.push(ref);
        } else if (isV5) {
            // V5 routes character, style, and outfit references in caller order through Precise Reference.
            preciseRefs.push(ref);
        } else if (ref.role === 'character' || ref.role === 'outfit' || Boolean(ref.referenceType)) {
            preciseRefs.push(ref);
        } else if (ref.role === 'style') {
            styleVibeRefs.push(ref);
        }
    }

    const rawDirectorImagesField = rawParams?.director_reference_images;
    const hasRawDirectorRefs = rawDirectorImagesField !== undefined
        && rawDirectorImagesField !== null
        && !(Array.isArray(rawDirectorImagesField) && rawDirectorImagesField.length === 0);
    if (preciseRefs.length > 0 && hasRawDirectorRefs) {
        throw createDispatchHttpError('Cannot specify both references and parameters.director_reference_images in the same request.', 400);
    }
    if (isV5 && Array.isArray(rawParams?.reference_image_multiple) && rawParams.reference_image_multiple.length > 0) {
        throw createDispatchHttpError(`NovelAI model "${model}" does not support Vibe Transfer (reference_image_multiple). Use Precise Reference instead.`, 400);
    }

    if (preciseRefs.length > 0) {
        assertPreciseReferenceSupported(model);
        if (preciseRefs.length > MAX_NOVEL_PRECISE_REFERENCES) {
            throw createDispatchHttpError(`NovelAI supports at most ${MAX_NOVEL_PRECISE_REFERENCES} character/precise references.`, 400);
        }
        // Validate captions before decoding/resizing any image.
        for (const ref of preciseRefs) {
            resolvePreciseCaption(ref, { isV5, model });
        }
    }
    if (styleVibeRefs.length > MAX_NOVEL_VIBE_REFERENCES) {
        throw createDispatchHttpError(`NovelAI supports at most ${MAX_NOVEL_VIBE_REFERENCES} style references.`, 400);
    }
    if (sourceRefs.length > 1) {
        throw createDispatchHttpError('NovelAI img2img supports at most 1 source image.', 400);
    }

    const rawCharPrompts = Array.isArray(body.characterPrompts)
        ? body.characterPrompts
        : (Array.isArray(rawParams?.characterPrompts) ? rawParams.characterPrompts : []);
    const normalizedCharPrompts = rawCharPrompts
        .filter(item => item && typeof item.prompt === 'string' && item.prompt.trim())
        .map(item => {
            const hasCenter = Number.isFinite(Number(item?.center?.x)) && Number.isFinite(Number(item?.center?.y));
            const center = hasCenter
                ? { x: Number(item.center.x), y: Number(item.center.y) }
                : { x: 0.5, y: 0.5 };
            return {
                prompt: item.prompt.trim(),
                negativePrompt: String(item.negativePrompt ?? item.negative_prompt ?? item.uc ?? '').trim(),
                center,
                hasCenter,
            };
        });

    const useRawV4Prompt = normalizedCharPrompts.length === 0 && rawParams?.v4_prompt && typeof rawParams.v4_prompt === 'object';
    const useCoords = useRawV4Prompt
        ? Boolean(rawParams.v4_prompt.use_coords ?? rawParams.use_coords ?? false)
        : normalizedCharPrompts.some(item => item.hasCenter);

    const sampler = isV5Medium
        ? V5_MEDIUM_SAMPLER
        : String(body.sampler ?? rawParams?.sampler ?? 'k_euler_ancestral');
    const steps = isV5Medium
        ? V5_MEDIUM_STEPS
        : Number(body.steps ?? rawParams?.steps ?? 28);
    const scale = Number(body.scale ?? rawParams?.scale ?? 5.5);
    const noiseSchedule = String(body.scheduler ?? rawParams?.noise_schedule ?? 'karras');
    const sm = isV4Plus || sampler === 'ddim' ? false : Boolean(body.sm ?? rawParams?.sm ?? false);
    const smDyn = isV4Plus || sampler === 'ddim' ? false : Boolean(body.sm_dyn ?? rawParams?.sm_dyn ?? false);

    let skipCfgAboveSigma = null;
    if (rawParams && Object.hasOwn(rawParams, 'skip_cfg_above_sigma')) {
        const rawSkip = rawParams.skip_cfg_above_sigma;
        if (rawSkip !== null && rawSkip !== undefined) {
            const parsedSkip = Number(rawSkip);
            if (!Number.isFinite(parsedSkip)) {
                throw createDispatchHttpError(`Invalid parameters.skip_cfg_above_sigma: ${rawSkip}`, 400);
            }
            skipCfgAboveSigma = parsedSkip;
        }
    } else if (!isV5 && body.variety_boost) {
        skipCfgAboveSigma = calculateSkipCfgAboveSigma(width, height, model);
    }

    const v4Prompt = useRawV4Prompt
        ? rawParams.v4_prompt
        : {
            caption: {
                base_caption: prompt,
                char_captions: normalizedCharPrompts.map(item => ({
                    char_caption: item.prompt,
                    centers: [item.center],
                })),
            },
            use_coords: useCoords,
            use_order: true,
        };

    const v4NegativePrompt = (normalizedCharPrompts.length === 0 && rawParams?.v4_negative_prompt && typeof rawParams.v4_negative_prompt === 'object')
        ? rawParams.v4_negative_prompt
        : {
            caption: {
                base_caption: negativePrompt,
                char_captions: normalizedCharPrompts.map(item => ({
                    char_caption: item.negativePrompt,
                    centers: [item.center],
                })),
            },
            legacy_uc: false,
        };

    const rawCfgRescale = body.cfg_rescale ?? rawParams?.cfg_rescale;
    let cfgRescale;
    if (isV5Medium) {
        cfgRescale = 0;
    } else if (rawCfgRescale !== undefined && rawCfgRescale !== null) {
        const parsedRescale = Number(rawCfgRescale);
        if (!Number.isFinite(parsedRescale)) {
            throw createDispatchHttpError(`Invalid cfg_rescale: ${rawCfgRescale}`, 400);
        }
        cfgRescale = parsedRescale;
    } else if (isV5) {
        cfgRescale = 0;
    }

    const hasSourceInput = sourceRefs.length > 0 || (typeof rawParams?.image === 'string' && rawParams.image.trim().length > 0);

    /** @type {Record<string, any>} */
    const parameters = {
        params_version: isV5 ? 4 : 3,
        prefer_brownian: Boolean(rawParams?.prefer_brownian ?? true),
        negative_prompt: negativePrompt,
        height,
        width,
        scale,
        seed,
        sampler,
        noise_schedule: noiseSchedule,
        steps,
        n_samples: 1,
        add_original_image: hasSourceInput,
        controlnet_strength: 1,
        deliberate_euler_ancestral_bug: false,
        dynamic_thresholding: isV4Plus ? false : Boolean(body.decrisper ?? rawParams?.dynamic_thresholding ?? false),
        legacy: false,
        legacy_v3_extend: false,
        sm,
        sm_dyn: smDyn,
        uncond_scale: 1,
        skip_cfg_above_sigma: skipCfgAboveSigma,
        use_coords: useCoords,
        characterPrompts: normalizedCharPrompts.map(item => ({
            prompt: item.prompt,
            uc: item.negativePrompt,
            center: item.center,
            enabled: true,
        })),
        reference_image_multiple: [],
        reference_information_extracted_multiple: [],
        reference_strength_multiple: [],
        v4_negative_prompt: v4NegativePrompt,
        v4_prompt: v4Prompt,
    };

    if (cfgRescale !== undefined) {
        parameters.cfg_rescale = cfgRescale;
    }

    if (isV5) {
        parameters.ucPresetId = isV5Medium ? 'heavy' : String(rawParams?.ucPresetId ?? 'none');
        parameters.qualityPresetId = String(rawParams?.qualityPresetId ?? 'none');
        parameters.image_format = String(rawParams?.image_format ?? 'png');
        parameters.legacy_uc = false;
        if (rawParams?.tag_hint_transparent_background === true) {
            parameters.tag_hint_transparent_background = true;
            parameters.straight_alpha = true;
        } else if (typeof rawParams?.straight_alpha === 'boolean') {
            parameters.straight_alpha = rawParams.straight_alpha;
        }
    } else {
        parameters.ucPreset = Number(rawParams?.ucPreset ?? 0);
        parameters.qualityToggle = Boolean(rawParams?.qualityToggle ?? false);
    }

    if (preciseRefs.length > 0) {
        const preparedImages = [];
        const descriptions = [];
        const infoExtracted = [];
        const strengths = [];
        const secondaryStrengths = [];
        const defaultStrength = isV5 ? 1 : 0.6;
        for (const ref of preciseRefs) {
            const prepared = isV5
                ? await bucketImageForNovelV5DirectorRef(ref.buffer)
                : await padImageForNovelDirectorRef(ref.buffer);
            preparedImages.push(prepared);
            descriptions.push({
                caption: {
                    base_caption: resolvePreciseCaption(ref, { isV5, model }),
                    char_captions: [],
                },
                legacy_uc: false,
            });
            infoExtracted.push(ref.informationExtracted ?? 1);
            strengths.push(Number((ref.strength ?? defaultStrength).toFixed(4)));
            secondaryStrengths.push(isV5 ? 0 : Number((1 - (ref.fidelity ?? 1)).toFixed(4)));
        }
        parameters.director_reference_images = preparedImages;
        parameters.director_reference_descriptions = descriptions;
        parameters.director_reference_information_extracted = infoExtracted;
        parameters.director_reference_strength_values = strengths;
        parameters.director_reference_secondary_strength_values = secondaryStrengths;
    } else if (hasRawDirectorRefs) {
        Object.assign(parameters, await normalizeRawDirectorReferences(rawParams, { isV5, model }));
    }

    if (styleVibeRefs.length > 0) {
        const encodedStyles = [];
        const styleInfo = [];
        const styleStrengths = [];
        for (const ref of styleVibeRefs) {
            encodedStyles.push(await resolveStyleVibeEncoding({
                directories,
                ref,
                model,
                fetchFn,
                key,
                imageBaseUrl,
                signal,
            }));
            styleInfo.push(ref.informationExtracted ?? 1);
            styleStrengths.push(Number((ref.strength ?? 0.6).toFixed(4)));
        }
        parameters.reference_image_multiple = encodedStyles;
        parameters.reference_information_extracted_multiple = styleInfo;
        parameters.reference_strength_multiple = styleStrengths;
    }

    let action = 'generate';
    if (sourceRefs.length > 0) {
        action = 'img2img';
        parameters.image = sourceRefs[0].base64;
        parameters.strength = Number((sourceRefs[0].strength ?? 0.7).toFixed(4));
        parameters.noise = 0;
        parameters.extra_noise_seed = seed;
        if (isV5) {
            parameters.color_correct = true;
        }
    } else if (typeof rawParams?.image === 'string' && rawParams.image.trim().length > 0) {
        const inlineSource = loadInlineMediaInput(rawParams.image);
        action = String(body.action || 'img2img');
        parameters.image = inlineSource.base64;
        parameters.strength = Number((rawParams.strength ?? 0.7).toFixed(4));
        parameters.noise = Number(rawParams.noise ?? 0);
        parameters.extra_noise_seed = Number(rawParams.extra_noise_seed ?? seed);
        if (isV5) {
            parameters.color_correct = Boolean(rawParams.color_correct ?? true);
        }
    }

    return {
        action,
        input: prompt,
        model,
        parameters,
    };
}

async function extractGeneratedImageBuffer(rawArrayBuffer) {
    const rawBuffer = Buffer.from(rawArrayBuffer);
    if (isDirectImageBuffer(rawBuffer)) {
        return rawBuffer;
    }
    for (const ext of ['.png', '.webp', '.jpg', '.jpeg']) {
        const extracted = await extractFileFromZipBuffer(rawArrayBuffer, ext);
        if (extracted) {
            return extracted;
        }
    }
    return null;
}

export async function dispatchSdNovelImage(ctx) {
    const body = ctx.body || {};
    ctx.inspection.startImage(extractImageMeta('novel', body));

    try {
        const customApiUrl = resolveSdApiUrl(body);
        const effectiveCustomUrl = String(body.novel_url || '').trim() || customApiUrl;
        const key = resolveSdSecret(ctx, [SECRET_KEYS.NOVEL], { allowEmpty: Boolean(effectiveCustomUrl) });
        const imageBaseUrl = trimTrailingSlash(effectiveCustomUrl || DEFAULT_IMAGE_NOVELAI) || DEFAULT_IMAGE_NOVELAI;
        const payload = await buildNovelGenerationPayload({
            directories: ctx.user?.directories,
            body,
            fetchFn: ctx.fetch,
            key,
            imageBaseUrl,
            signal: ctx.signal,
        });

        const generateUrl = `${imageBaseUrl}/ai/generate-image`;
        const authHeaders = key ? { 'Authorization': `Bearer ${key}` } : {};
        ctx.inspection.attach(generateUrl, key);
        const encodedRequest = encodeNovelUpstreamRequest(payload);
        const generateResult = await ctx.fetch(generateUrl, {
            method: 'POST',
            headers: {
                ...authHeaders,
                ...encodedRequest.headers,
            },
            body: encodedRequest.body,
            signal: ctx.signal,
        });

        ctx.emit.head({ status: generateResult.status, headers: generateResult.headers });
        if (!generateResult.ok) {
            const text = await generateResult.text().catch(() => '');
            const err = new Error(`NovelAI returned HTTP ${generateResult.status}`);
            ctx.inspection.failImage(err, generateResult.status || 500);
            if (text) {
                ctx.emit.chunk(new TextEncoder().encode(text));
            }
            ctx.emit.end();
            return;
        }

        const archiveBuffer = await generateResult.arrayBuffer();
        const imageBuffer = await extractGeneratedImageBuffer(archiveBuffer);
        if (!imageBuffer) {
            throw new Error('NovelAI generated an archive, but no image file was found.');
        }

        let finalBase64 = imageBuffer.toString('base64');

        if (!isNaN(Number(body.upscale_ratio)) && Number(body.upscale_ratio) > 1) {
            const upscaleBase = trimTrailingSlash(effectiveCustomUrl || DEFAULT_API_NOVELAI) || DEFAULT_API_NOVELAI;
            const upscaleUrl = `${upscaleBase}/ai/upscale`;
            const upscaleResult = await ctx.fetch(upscaleUrl, {
                method: 'POST',
                headers: {
                    ...authHeaders,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    image: finalBase64,
                    height: payload.parameters.height,
                    width: payload.parameters.width,
                    scale: body.upscale_ratio,
                }),
                signal: ctx.signal,
            });
            if (!upscaleResult.ok) {
                const errText = await upscaleResult.text().catch(() => '');
                throw new Error(`NovelAI upscale failed (HTTP ${upscaleResult.status}): ${errText || upscaleResult.statusText}`);
            }
            const upscaledArchive = await upscaleResult.arrayBuffer();
            const upscaledImage = await extractGeneratedImageBuffer(upscaledArchive);
            if (!upscaledImage) {
                throw new Error('NovelAI upscale returned an archive without an image file.');
            }
            finalBase64 = upscaledImage.toString('base64');
        }

        ctx.inspection.completeImage({ format: 'png', data: finalBase64 });
        ctx.emit.chunk(new TextEncoder().encode(finalBase64));
        ctx.emit.end();
    } catch (error) {
        handleSdDispatchError(ctx, error, 'NovelAI');
    }
}
