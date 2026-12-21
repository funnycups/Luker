// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Single source of truth for Image Generation backend capabilities, sizing
// modes, pixel budget tiers, resolution tiers, parameter visibility, and
// backwards-compatible legacy inference across all 26 image sources.

import { resolveGeminiCapabilities } from '../../lib/capabilities/gemini.js';
import {
    SUPPORTED_ASPECT_RATIOS,
    fitDimensionsToBounds,
    parseAspectRatio,
    pickClosestAspectRatio,
    resolveAspectRatioDimensions,
} from './aspect-ratio.js';

export const PIXEL_BUDGET_PRESETS = Object.freeze([
    Object.freeze({ id: '0.5mp', area: 500_000, label: '0.5 MP' }),
    Object.freeze({ id: '1mp', area: 1_000_000, label: '1 MP' }),
    Object.freeze({ id: '1.5mp', area: 1_500_000, label: '1.5 MP' }),
    Object.freeze({ id: '2mp', area: 2_000_000, label: '2 MP' }),
]);

export const PIXEL_BUDGET_AREAS = Object.freeze({
    '0.5mp': 500_000,
    '1mp': 1_000_000,
    '1.5mp': 1_500_000,
    '2mp': 2_000_000,
});

export const XAI_LEGACY_2K_PIXEL_THRESHOLD = 1296 * 864;
export const NOVEL_ANLAS_FREE_MAX_PIXELS = 1024 * 1024;
export const ZAI_COGVIEW_MAX_PIXELS = Math.pow(2, 21);

export const ZAI_COGVIDEO_SIZES = Object.freeze([
    '1280x720',
    '720x1280',
    '1024x1024',
    '1920x1080',
    '1080x1920',
    '2048x1080',
    '3840x2160',
]);

// downstream-limit(protocol): Default SD CFG scale range across standard backends
const DEFAULT_CFG_BOUNDS = Object.freeze({ min: 1, max: 30, step: 0.1 });
// downstream-limit(protocol): BFL flux-pro and flux-dev schemas enforce 1.5 <= guidance <= 5 and reject out-of-range requests with HTTP 422
const BFL_CFG_BOUNDS = Object.freeze({ min: 1.5, max: 5, step: 0.1 });
// downstream-limit(protocol): FAL.AI and AIMLAPI SD-like image schemas enforce 1 <= guidance_scale <= 20 and reject out-of-range requests with HTTP 422
const FAL_AIML_CFG_BOUNDS = Object.freeze({ min: 1, max: 20, step: 0.1 });

const GOOGLE_IMAGEN_RATIOS = Object.freeze(['1:1', '3:4', '4:3', '9:16', '16:9']);
const GEMINI_IMAGE_RATIOS = Object.freeze(['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']);
const STABILITY_RATIOS = Object.freeze(['1:1', '2:3', '3:2', '4:5', '5:4', '9:16', '16:9', '9:21', '21:9']);
const MINIMAX_RATIOS = Object.freeze(['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9']);
const BFL_ULTRA_RATIOS = Object.freeze(['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '9:21', '21:9']);
const XAI_RATIOS = Object.freeze(['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '9:19.5', '19.5:9', '9:20', '20:9', '1:2', '2:1']);
const VIDEO_RATIOS = Object.freeze(['16:9', '9:16']);
const ZAI_VIDU_RATIOS = Object.freeze(['1:1', '16:9', '9:16']);
const OPENAI_GPT_IMAGE_RATIOS = Object.freeze(['1:1', '2:3', '3:2']);
const OPENAI_DALLE3_RATIOS = Object.freeze(['1:1', '9:16', '16:9']);
const GOOGLE_OR_TIERS = Object.freeze(['', '1K', '2K', '4K']);
const GOOGLE_IMAGEN4_TIERS = Object.freeze(['', '1K', '2K']);
const XAI_TIERS = Object.freeze(['1K', '2K']);
const DALLE2_SQUARE_SIZES = Object.freeze([512, 1024]);

export const SOURCE_DISPLAY_NAMES = Object.freeze({
    aimlapi: 'AI/ML API',
    auto: 'SD WebUI',
    bfl: 'BFL',
    chat_image: 'Chat Multimodal',
    chutes: 'Chutes',
    comfy: 'ComfyUI',
    custom: 'Custom OpenAI',
    drawthings: 'DrawThings',
    electronhub: 'Electron Hub',
    falai: 'FAL.AI',
    google: 'Google AI',
    horde: 'Stable Horde',
    huggingface: 'HuggingFace',
    minimax: 'MiniMax',
    nanogpt: 'NanoGPT',
    novel: 'NovelAI',
    openai: 'OpenAI',
    openrouter: 'OpenRouter',
    pollinations: 'Pollinations',
    sdcpp: 'sd.cpp',
    stability: 'Stability AI',
    togetherai: 'TogetherAI',
    vlad: 'SD.Next',
    workersai: 'Workers AI',
    xai: 'xAI',
    zai: 'Z.AI',
});

export function isGeminiNativeImageModel(model) {
    const m = String(model || '').trim().toLowerCase();
    return Boolean(m) && !/^imagen|^imagegeneration|^veo/i.test(m);
}

export function isOpenAiGptImageModel(model) {
    const m = String(model || '').trim().toLowerCase();
    return /(?:^|\/)(?:gpt-image|chatgpt-image)/i.test(m);
}

export function isAimlapiSdLikeModel(model) {
    const m = String(model || '').trim().toLowerCase();
    return m.startsWith('flux/')
        || m.startsWith('stable')
        || m === 'recraft-v3'
        || m === 'triposr';
}

function makePixelBounds({ minSide = 64, maxSide = 2048, align = 64, maxPixels = null, constraintCode = '' } = {}) {
    return Object.freeze({
        minSide,
        maxSide,
        align,
        maxPixels,
        constraintCode,
    });
}

function makeProfile({
    sizingMode,
    resolutionTiers = [],
    fixedSquareSizes = [],
    discreteSizes = [],
    supportedAspectRatios = SUPPORTED_ASPECT_RATIOS,
    pixelBounds = null,
    params = {},
}) {
    const supportsCfg = Boolean(params.supportsCfg);
    const cfgBounds = Object.hasOwn(params, 'cfgBounds')
        ? params.cfgBounds
        : (supportsCfg ? DEFAULT_CFG_BOUNDS : null);
    return Object.freeze({
        sizingMode,
        resolutionTiers: Object.freeze([...resolutionTiers]),
        fixedSquareSizes: Object.freeze([...fixedSquareSizes]),
        discreteSizes: Object.freeze([...discreteSizes]),
        supportedAspectRatios: Object.freeze([...supportedAspectRatios]),
        pixelBounds: pixelBounds ? makePixelBounds(pixelBounds) : null,
        params: Object.freeze({
            supportsModelSelect: true,
            supportsSteps: false,
            supportsCfg: false,
            supportsSeed: false,
            supportsNegativePrompt: false,
            supportsDynamicAspectRatio: sizingMode !== 'fixed_square_sizes' && sizingMode !== 'model_controlled',
            supportsGoogleEnhance: false,
            supportsGoogleDuration: false,
            googleDurations: Object.freeze([]),
            supportsBflUpsampling: false,
            promptStyleKind: 'natural',
            ...params,
            cfgBounds,
        }),
    });
}

/**
 * Aligns a CFG scale value to a backend's protocol-declared `cfgBounds`.
 * Returns the numeric scale unchanged when the backend declares no bounds.
 */
export function clampCfgScaleToBounds(rawScale, cfgBounds) {
    const numeric = Number(rawScale);
    if (!cfgBounds || typeof cfgBounds !== 'object') {
        return Number.isFinite(numeric) ? numeric : 7;
    }
    const min = Number(cfgBounds.min);
    const max = Number(cfgBounds.max);
    const step = Number(cfgBounds.step);
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
        return Number.isFinite(numeric) ? numeric : 7;
    }
    const base = Number.isFinite(numeric) ? numeric : min;
    const clamped = Math.min(max, Math.max(min, base));
    if (Number.isFinite(step) && step > 0) {
        const stepStr = String(step);
        const decimals = stepStr.includes('.') ? stepStr.split('.')[1].length : 0;
        const snapped = Math.round((clamped - min) / step) * step + min;
        const bounded = Math.min(max, Math.max(min, snapped));
        return Number(bounded.toFixed(decimals));
    }
    return clamped;
}

function parseDiscreteSize(sizeStr) {
    const match = /^(\d+)x(\d+)$/i.exec(String(sizeStr || '').trim());
    if (!match) return null;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return null;
    }
    return { width, height, label: `${width}x${height}` };
}

export function pickClosestDiscreteSize(targetWidth, targetHeight, discreteSizes = []) {
    const parsed = (Array.isArray(discreteSizes) ? discreteSizes : [])
        .map(parseDiscreteSize)
        .filter(Boolean);
    if (parsed.length === 0) {
        return null;
    }
    const w = normalizePositiveNumber(targetWidth, 1024);
    const h = normalizePositiveNumber(targetHeight, 1024);
    const targetLogRatio = Math.log(w / h);
    const targetLogArea = Math.log(w * h);

    let best = parsed[0];
    let bestScore = Infinity;
    for (const candidate of parsed) {
        const ratioDist = Math.abs(Math.log(candidate.width / candidate.height) - targetLogRatio);
        const areaDist = Math.abs(Math.log(candidate.width * candidate.height) - targetLogArea);
        // Strongly prioritize aspect ratio fidelity, then closest pixel budget.
        const score = (ratioDist * 4) + areaDist;
        if (score < bestScore) {
            bestScore = score;
            best = candidate;
        }
    }
    return best;
}

/**
 * Resolves the deterministic backend capability and sizing profile for any of
 * the 26 image generation sources and model variants.
 */
export function resolveBackendProfile(sdSettings = {}, runtimeContext = {}) {
    const source = String(sdSettings?.source || '').trim().toLowerCase();
    const model = String(sdSettings?.model || '').trim();
    const lowerModel = model.toLowerCase();
    const effectiveGoogleApi = String(
        runtimeContext?.effectiveGoogleApi
        || sdSettings?.google_api
        || 'makersuite',
    ).trim().toLowerCase();

    switch (source) {
        case 'auto':
        case 'vlad':
        case 'comfy':
        case 'sdcpp':
        case 'drawthings':
        case 'horde':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: true,
                    supportsCfg: true,
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'tag_or_mixed',
                },
            });

        case 'chutes':
        case 'nanogpt':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: true,
                    supportsCfg: true,
                    supportsSeed: false,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'tag_or_mixed',
                },
            });

        case 'workersai':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: true,
                    supportsCfg: true,
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'tag_or_mixed',
                },
            });

        case 'togetherai':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: true,
                    supportsCfg: false,
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'tag_or_mixed',
                },
            });

        case 'pollinations':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: false,
                    supportsCfg: false,
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'natural',
                },
            });

        case 'electronhub':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64, constraintCode: 'electronhub_closest' },
                params: {
                    supportsSteps: false,
                    supportsCfg: false,
                    supportsSeed: false,
                    supportsNegativePrompt: false,
                    promptStyleKind: 'natural',
                },
            });

        case 'custom':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: false,
                    supportsCfg: false,
                    supportsSeed: false,
                    supportsNegativePrompt: false,
                    promptStyleKind: 'natural',
                },
            });

        case 'novel': {
            const guarded = Boolean(sdSettings?.novel_anlas_guard);
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: {
                    minSide: 64,
                    maxSide: 2048,
                    align: 64,
                    maxPixels: guarded ? NOVEL_ANLAS_FREE_MAX_PIXELS : null,
                    constraintCode: guarded ? 'novel_anlas_guard' : '',
                },
                params: {
                    supportsSteps: true,
                    supportsCfg: true,
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'tag_or_mixed',
                },
            });
        }

        case 'bfl': {
            if (lowerModel.endsWith('-ultra')) {
                return makeProfile({
                    sizingMode: 'aspect_only',
                    supportedAspectRatios: BFL_ULTRA_RATIOS,
                    params: {
                        supportsSteps: false,
                        supportsCfg: false,
                        supportsSeed: true,
                        supportsNegativePrompt: false,
                        supportsBflUpsampling: false,
                        promptStyleKind: 'natural',
                    },
                });
            }
            const isPro11 = lowerModel.endsWith('-pro-1.1');
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 256, maxSide: 1440, align: 32, constraintCode: 'bfl_max_1440' },
                params: {
                    supportsSteps: !isPro11,
                    supportsCfg: !isPro11,
                    cfgBounds: isPro11 ? null : BFL_CFG_BOUNDS,
                    supportsSeed: true,
                    supportsNegativePrompt: false,
                    supportsBflUpsampling: true,
                    promptStyleKind: 'natural',
                },
            });
        }

        case 'falai':
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 256, maxSide: 1440, align: 32, constraintCode: 'falai_max_1440' },
                params: {
                    supportsSteps: true,
                    supportsCfg: true,
                    cfgBounds: FAL_AIML_CFG_BOUNDS,
                    supportsSeed: true,
                    supportsNegativePrompt: false,
                    promptStyleKind: 'tag_or_mixed',
                },
            });

        case 'aimlapi': {
            if (isAimlapiSdLikeModel(lowerModel)) {
                return makeProfile({
                    sizingMode: 'pixel_budget',
                    pixelBounds: { minSide: 256, maxSide: 1440, align: 32, constraintCode: 'aimlapi_max_1440' },
                    params: {
                        supportsSteps: true,
                        supportsCfg: true,
                        cfgBounds: FAL_AIML_CFG_BOUNDS,
                        supportsSeed: true,
                        supportsNegativePrompt: false,
                        promptStyleKind: 'natural',
                    },
                });
            }
            if (isOpenAiGptImageModel(lowerModel)) {
                return makeProfile({
                    sizingMode: 'aspect_only',
                    supportedAspectRatios: OPENAI_GPT_IMAGE_RATIOS,
                    params: {
                        supportsSteps: false,
                        supportsCfg: false,
                        supportsSeed: false,
                        supportsNegativePrompt: false,
                        promptStyleKind: 'natural',
                    },
                });
            }
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: false,
                    supportsCfg: false,
                    supportsSeed: false,
                    supportsNegativePrompt: false,
                    promptStyleKind: 'natural',
                },
            });
        }

        case 'zai': {
            if (/vidu/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'aspect_only',
                    supportedAspectRatios: ZAI_VIDU_RATIOS,
                    params: { promptStyleKind: 'natural' },
                });
            }
            if (/cogvideox/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'pixel_budget',
                    discreteSizes: ZAI_COGVIDEO_SIZES,
                    supportedAspectRatios: ZAI_VIDU_RATIOS,
                    pixelBounds: { minSide: 512, maxSide: 3840, align: 16, constraintCode: 'zai_cogvideo_sizes' },
                    params: { promptStyleKind: 'natural' },
                });
            }
            const isGlmImage = /glm-image/i.test(lowerModel);
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: {
                    minSide: 512,
                    maxSide: 2048,
                    align: isGlmImage ? 32 : 16,
                    maxPixels: ZAI_COGVIEW_MAX_PIXELS,
                    constraintCode: 'zai_cogview_max_pixels',
                },
                params: { promptStyleKind: 'natural' },
            });
        }

        case 'google': {
            if (/^veo-/i.test(lowerModel)) {
                const isVeo3 = /^veo-3/i.test(lowerModel);
                return makeProfile({
                    sizingMode: 'aspect_only',
                    supportedAspectRatios: VIDEO_RATIOS,
                    params: {
                        supportsSeed: isVeo3,
                        supportsNegativePrompt: true,
                        supportsGoogleEnhance: effectiveGoogleApi === 'vertexai',
                        supportsGoogleDuration: true,
                        googleDurations: Object.freeze(isVeo3 ? [4, 6, 8] : [6, 8]),
                        promptStyleKind: 'natural',
                    },
                });
            }
            if (isGeminiNativeImageModel(lowerModel)) {
                const geminiCaps = resolveGeminiCapabilities(model);
                const supportsImageSize = Boolean(geminiCaps?.media?.imageSize);
                return makeProfile({
                    sizingMode: supportsImageSize ? 'resolution_tier' : 'aspect_only',
                    resolutionTiers: supportsImageSize ? GOOGLE_OR_TIERS : [],
                    supportedAspectRatios: GEMINI_IMAGE_RATIOS,
                    params: {
                        supportsSeed: true,
                        supportsNegativePrompt: true,
                        supportsGoogleEnhance: false,
                        supportsGoogleDuration: false,
                        promptStyleKind: 'natural',
                    },
                });
            }
            const isVertex = effectiveGoogleApi === 'vertexai';
            const isImagen4 = /^imagen-4/i.test(lowerModel);
            return makeProfile({
                sizingMode: isImagen4 ? 'resolution_tier' : 'aspect_only',
                resolutionTiers: isImagen4 ? GOOGLE_IMAGEN4_TIERS : [],
                supportedAspectRatios: GOOGLE_IMAGEN_RATIOS,
                params: {
                    supportsSeed: isVertex,
                    supportsNegativePrompt: isVertex,
                    supportsGoogleEnhance: isVertex,
                    supportsGoogleDuration: false,
                    promptStyleKind: 'natural',
                },
            });
        }

        case 'openrouter':
            return makeProfile({
                sizingMode: 'resolution_tier',
                resolutionTiers: GOOGLE_OR_TIERS,
                supportedAspectRatios: GEMINI_IMAGE_RATIOS,
                params: {
                    supportsSeed: false,
                    supportsNegativePrompt: false,
                    promptStyleKind: 'natural',
                },
            });

        case 'xai': {
            // Default to grok-imagine when model list hasn't loaded yet so UI shows xAI tiers immediately.
            if (!lowerModel || /grok-imagine/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'resolution_tier',
                    resolutionTiers: XAI_TIERS,
                    supportedAspectRatios: XAI_RATIOS,
                    params: {
                        supportsSeed: false,
                        supportsNegativePrompt: false,
                        promptStyleKind: 'natural',
                    },
                });
            }
            return makeProfile({
                sizingMode: 'model_controlled',
                supportedAspectRatios: [],
                params: {
                    supportsDynamicAspectRatio: false,
                    promptStyleKind: 'natural',
                },
            });
        }

        case 'openai': {
            if (/dall-e-2/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'fixed_square_sizes',
                    fixedSquareSizes: DALLE2_SQUARE_SIZES,
                    supportedAspectRatios: [],
                    params: {
                        supportsDynamicAspectRatio: false,
                        promptStyleKind: 'natural',
                    },
                });
            }
            if (/sora-2/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'aspect_only',
                    supportedAspectRatios: VIDEO_RATIOS,
                    params: { promptStyleKind: 'natural' },
                });
            }
            if (/dall-e-3/i.test(lowerModel)) {
                return makeProfile({
                    sizingMode: 'aspect_only',
                    supportedAspectRatios: OPENAI_DALLE3_RATIOS,
                    params: { promptStyleKind: 'natural' },
                });
            }
            return makeProfile({
                sizingMode: 'aspect_only',
                supportedAspectRatios: OPENAI_GPT_IMAGE_RATIOS,
                params: { promptStyleKind: 'natural' },
            });
        }

        case 'stability':
            return makeProfile({
                sizingMode: 'aspect_only',
                supportedAspectRatios: STABILITY_RATIOS,
                params: {
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'natural',
                },
            });

        case 'minimax':
            return makeProfile({
                sizingMode: 'aspect_only',
                supportedAspectRatios: MINIMAX_RATIOS,
                params: {
                    supportsSeed: true,
                    supportsNegativePrompt: false,
                    promptStyleKind: 'natural',
                },
            });

        case 'chat_image':
            return makeProfile({
                sizingMode: 'aspect_only',
                supportedAspectRatios: SUPPORTED_ASPECT_RATIOS,
                params: {
                    supportsSeed: false,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'natural',
                },
            });

        case 'huggingface':
            return makeProfile({
                sizingMode: 'model_controlled',
                supportedAspectRatios: [],
                params: {
                    supportsModelSelect: false,
                    supportsDynamicAspectRatio: false,
                    promptStyleKind: 'natural',
                },
            });

        default:
            return makeProfile({
                sizingMode: 'pixel_budget',
                pixelBounds: { minSide: 64, maxSide: 2048, align: 64 },
                params: {
                    supportsSteps: true,
                    supportsCfg: true,
                    supportsSeed: true,
                    supportsNegativePrompt: true,
                    promptStyleKind: 'tag_or_mixed',
                },
            });
    }
}

function normalizePositiveNumber(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Resolves the effective resolution tier (`'' | '1K' | '2K' | '4K'`) for a
 * `resolution_tier` source, preserving legacy xAI threshold behavior when
 * `resolution_tier` is unset and clamping unsupported tiers safely.
 */
export function resolveEffectiveResolutionTier(sdSettings = {}, profile = null) {
    const activeProfile = profile || resolveBackendProfile(sdSettings);
    if (activeProfile.sizingMode !== 'resolution_tier' || activeProfile.resolutionTiers.length === 0) {
        return '';
    }

    const tiers = activeProfile.resolutionTiers;
    const raw = String(sdSettings?.resolution_tier ?? '').trim().toUpperCase();

    if (raw) {
        if (tiers.includes(raw)) {
            return raw;
        }
        // Gracefully clamp to the highest supported discrete tier (e.g. '4K' -> '2K' on xAI).
        const nonEmpty = tiers.filter(Boolean);
        return nonEmpty.length > 0 ? nonEmpty[nonEmpty.length - 1] : '';
    }

    if (tiers.includes('')) {
        return '';
    }

    // Legacy xAI behavior when `resolution_tier` has never been explicitly saved.
    const width = normalizePositiveNumber(sdSettings?.width, 512);
    const height = normalizePositiveNumber(sdSettings?.height, 512);
    const legacyTier = (width * height) > XAI_LEGACY_2K_PIXEL_THRESHOLD ? '2K' : '1K';
    return tiers.includes(legacyTier) ? legacyTier : tiers[0];
}

/**
 * Resolves the effective default aspect ratio within `profile.supportedAspectRatios`.
 */
export function resolveDefaultAspectRatio(sdSettings = {}, profile = null) {
    const activeProfile = profile || resolveBackendProfile(sdSettings);
    const supported = activeProfile.supportedAspectRatios;
    if (!supported || supported.length === 0) {
        return '';
    }
    const saved = String(sdSettings?.default_aspect_ratio ?? '').trim();
    if (saved) {
        try {
            return pickClosestAspectRatio(saved, supported);
        } catch {
            // Fall through to legacy width/height ratio inference.
        }
    }
    const width = normalizePositiveNumber(sdSettings?.width, 512);
    const height = normalizePositiveNumber(sdSettings?.height, 512);
    return pickClosestAspectRatio(width / height, supported);
}

/**
 * Infers UI sizing state from legacy `(width, height)` when new fields are absent,
 * guaranteeing zero silent pixel drift for existing users.
 */
export function inferLegacySizingState(sdSettings = {}, profile = null) {
    const activeProfile = profile || resolveBackendProfile(sdSettings);
    const width = Math.round(normalizePositiveNumber(sdSettings?.width, 512));
    const height = Math.round(normalizePositiveNumber(sdSettings?.height, 512));
    const defaultAspectRatio = resolveDefaultAspectRatio(sdSettings, activeProfile);
    const resolutionTier = resolveEffectiveResolutionTier(sdSettings, activeProfile);
    const fixedSquareSize = activeProfile.fixedSquareSizes.length > 0
        ? (width <= 512 && height <= 512 ? 512 : 1024)
        : 0;

    const explicitPreset = String(sdSettings?.size_preset ?? '').trim().toLowerCase();
    if (explicitPreset === 'custom' || Object.hasOwn(PIXEL_BUDGET_AREAS, explicitPreset)) {
        return {
            sizePreset: explicitPreset,
            defaultAspectRatio,
            resolutionTier,
            fixedSquareSize,
        };
    }

    // Check for an exact match against a standard decimal MP preset + standard aspect ratio.
    const bounds = activeProfile.pixelBounds;
    const align = bounds?.align ?? 64;
    for (const preset of PIXEL_BUDGET_PRESETS) {
        for (const ratio of SUPPORTED_ASPECT_RATIOS) {
            const candidate = resolveAspectRatioDimensions({
                aspectRatio: ratio,
                targetArea: preset.area,
                align,
                bounds,
            });
            const resolvedCandidate = activeProfile.discreteSizes.length > 0
                ? (pickClosestDiscreteSize(candidate.width, candidate.height, activeProfile.discreteSizes) || candidate)
                : candidate;
            if (resolvedCandidate.width === width && resolvedCandidate.height === height) {
                return {
                    sizePreset: preset.id,
                    defaultAspectRatio: activeProfile.supportedAspectRatios.length > 0
                        ? pickClosestAspectRatio(ratio, activeProfile.supportedAspectRatios)
                        : ratio,
                    resolutionTier,
                    fixedSquareSize,
                };
            }
        }
    }

    return {
        sizePreset: 'custom',
        defaultAspectRatio,
        resolutionTier,
        fixedSquareSize,
    };
}

/**
 * Computes canonical `(width, height)` synced back to `extension_settings.sd`
 * whenever the user edits the new orthogonal sizing controls.
 */
export function computeSyncedDimensionsForControls({
    sizePreset = '',
    defaultAspectRatio = '1:1',
    resolutionTier = '',
    fixedSquareSize = 1024,
    currentWidth = 1024,
    currentHeight = 1024,
    profile = null,
}) {
    const activeProfile = profile || resolveBackendProfile({});
    const wFallback = Math.round(normalizePositiveNumber(currentWidth, 1024));
    const hFallback = Math.round(normalizePositiveNumber(currentHeight, 1024));

    if (activeProfile.sizingMode === 'fixed_square_sizes') {
        const size = Number(fixedSquareSize) <= 512 ? 512 : 1024;
        return { width: size, height: size };
    }

    if (activeProfile.sizingMode === 'model_controlled') {
        return { width: wFallback, height: hFallback };
    }

    const ratio = defaultAspectRatio || '1:1';

    if (activeProfile.sizingMode === 'pixel_budget') {
        if (!Object.hasOwn(PIXEL_BUDGET_AREAS, sizePreset)) {
            return { width: wFallback, height: hFallback };
        }
        const dims = resolveAspectRatioDimensions({
            aspectRatio: ratio,
            targetArea: PIXEL_BUDGET_AREAS[sizePreset],
            bounds: activeProfile.pixelBounds,
            supportedAspectRatios: activeProfile.discreteSizes.length > 0 ? activeProfile.supportedAspectRatios : null,
        });
        if (activeProfile.discreteSizes.length > 0) {
            const snapped = pickClosestDiscreteSize(dims.width, dims.height, activeProfile.discreteSizes);
            if (snapped) {
                return { width: snapped.width, height: snapped.height };
            }
        }
        return { width: dims.width, height: dims.height };
    }

    // For `resolution_tier` and `aspect_only`, keep `sd.width`/`sd.height` aligned with the chosen
    // aspect ratio (at ~2MP when xAI 2K is active, otherwise ~1MP) so legacy consumers see matching proportions.
    const canonicalArea = (resolutionTier === '2K' || resolutionTier === '4K')
        ? PIXEL_BUDGET_AREAS['2mp']
        : PIXEL_BUDGET_AREAS['1mp'];
    const dims = resolveAspectRatioDimensions({
        aspectRatio: ratio,
        targetArea: canonicalArea,
        align: 64,
        supportedAspectRatios: activeProfile.supportedAspectRatios,
    });
    return { width: dims.width, height: dims.height };
}

/**
 * Resolves exact outgoing `(width, height, aspectRatio, resolutionTier, constrained)`
 * for a generation call across all 26 sources.
 */
export function resolveDimensionsForSizing(sdSettings = {}, {
    aspectRatio = '',
    width = undefined,
    height = undefined,
    resolutionTier: requestedResolutionTier = '',
    profile = null,
    runtimeContext = {},
    novelUnlimited = false,
} = {}) {
    const activeProfile = profile || resolveBackendProfile(sdSettings, runtimeContext);
    const inferred = inferLegacySizingState(sdSettings, activeProfile);
    const tierOverride = String(requestedResolutionTier ?? '').trim().toUpperCase();
    const resolutionTier = tierOverride
        ? resolveEffectiveResolutionTier({ ...sdSettings, resolution_tier: tierOverride }, activeProfile)
        : inferred.resolutionTier;

    const hasExplicitDimensions = width !== undefined && height !== undefined;
    const baseWidth = Math.round(normalizePositiveNumber(width ?? sdSettings?.width, 512));
    const baseHeight = Math.round(normalizePositiveNumber(height ?? sdSettings?.height, 512));
    const requestedRatio = String(aspectRatio ?? '').trim();

    if (activeProfile.sizingMode === 'model_controlled') {
        return {
            width: baseWidth,
            height: baseHeight,
            aspectRatio: '',
            resolutionTier: '',
            constrained: false,
        };
    }

    if (activeProfile.sizingMode === 'fixed_square_sizes') {
        const size = hasExplicitDimensions
            ? (baseWidth <= 512 && baseHeight <= 512 ? 512 : 1024)
            : (inferred.fixedSquareSize || 1024);
        return {
            width: size,
            height: size,
            aspectRatio: '1:1',
            resolutionTier: '',
            constrained: hasExplicitDimensions && (size !== baseWidth || size !== baseHeight),
        };
    }

    const freeRatioPixelBudget = activeProfile.sizingMode === 'pixel_budget' && activeProfile.discreteSizes.length === 0;
    let effectiveRatio;
    if (requestedRatio) {
        effectiveRatio = freeRatioPixelBudget
            ? parseAspectRatio(requestedRatio).normalized
            : (activeProfile.supportedAspectRatios.length > 0
                ? pickClosestAspectRatio(requestedRatio, activeProfile.supportedAspectRatios)
                : parseAspectRatio(requestedRatio).normalized);
    } else if (hasExplicitDimensions) {
        effectiveRatio = activeProfile.supportedAspectRatios.length > 0
            ? pickClosestAspectRatio(baseWidth / baseHeight, activeProfile.supportedAspectRatios)
            : `${baseWidth}:${baseHeight}`;
    } else {
        effectiveRatio = inferred.defaultAspectRatio;
    }

    if (activeProfile.sizingMode === 'resolution_tier' || activeProfile.sizingMode === 'aspect_only') {
        if (hasExplicitDimensions && !requestedRatio) {
            return {
                width: baseWidth,
                height: baseHeight,
                aspectRatio: effectiveRatio || '1:1',
                resolutionTier,
                constrained: false,
            };
        }
        const dims = resolveAspectRatioDimensions({
            aspectRatio: effectiveRatio || '1:1',
            width: baseWidth,
            height: baseHeight,
            align: 64,
            supportedAspectRatios: activeProfile.supportedAspectRatios,
        });
        return {
            width: dims.width,
            height: dims.height,
            aspectRatio: dims.aspectRatio,
            resolutionTier,
            constrained: false,
        };
    }

    // `pixel_budget`
    const isStandardPreset = Object.hasOwn(PIXEL_BUDGET_AREAS, inferred.sizePreset);
    const novelOpusFree = String(sdSettings?.source || '').trim().toLowerCase() === 'novel'
        && Boolean(sdSettings?.novel_anlas_guard)
        && Boolean(novelUnlimited);

    // Explicit width/height override (e.g. caller passed exact dimensions)
    if (hasExplicitDimensions) {
        if (activeProfile.discreteSizes.length > 0) {
            const snapped = pickClosestDiscreteSize(baseWidth, baseHeight, activeProfile.discreteSizes);
            if (snapped) {
                return {
                    width: snapped.width,
                    height: snapped.height,
                    aspectRatio: requestedRatio ? effectiveRatio : pickClosestAspectRatio(snapped.width / snapped.height, activeProfile.supportedAspectRatios),
                    resolutionTier: '',
                    constrained: snapped.width !== baseWidth || snapped.height !== baseHeight,
                };
            }
        }
        const fitted = activeProfile.pixelBounds
            ? fitDimensionsToBounds(baseWidth, baseHeight, activeProfile.pixelBounds)
            : { width: baseWidth, height: baseHeight, constrained: false };
        return {
            width: fitted.width,
            height: fitted.height,
            aspectRatio: requestedRatio ? effectiveRatio : pickClosestAspectRatio(fitted.width / fitted.height, activeProfile.supportedAspectRatios),
            resolutionTier: '',
            constrained: fitted.constrained,
        };
    }

    // Non-dynamic call under `custom` keeps exact user-configured W×H (fitted into backend bounds).
    if (!requestedRatio && !isStandardPreset) {
        if (activeProfile.discreteSizes.length > 0) {
            const snapped = pickClosestDiscreteSize(baseWidth, baseHeight, activeProfile.discreteSizes);
            if (snapped) {
                return {
                    width: snapped.width,
                    height: snapped.height,
                    aspectRatio: pickClosestAspectRatio(snapped.width / snapped.height, activeProfile.supportedAspectRatios),
                    resolutionTier: '',
                    constrained: snapped.width !== baseWidth || snapped.height !== baseHeight,
                };
            }
        }
        if (novelOpusFree) {
            const dims = resolveAspectRatioDimensions({
                aspectRatio: inferred.defaultAspectRatio || '1:1',
                width: baseWidth,
                height: baseHeight,
                novelOpusFree: true,
            });
            return {
                width: dims.width,
                height: dims.height,
                aspectRatio: dims.aspectRatio,
                resolutionTier: '',
                constrained: dims.width !== baseWidth || dims.height !== baseHeight,
            };
        }
        const fitted = activeProfile.pixelBounds
            ? fitDimensionsToBounds(baseWidth, baseHeight, activeProfile.pixelBounds)
            : { width: baseWidth, height: baseHeight, constrained: false };
        return {
            width: fitted.width,
            height: fitted.height,
            aspectRatio: inferred.defaultAspectRatio,
            resolutionTier: '',
            constrained: fitted.constrained,
        };
    }

    const targetArea = isStandardPreset ? PIXEL_BUDGET_AREAS[inferred.sizePreset] : (baseWidth * baseHeight);
    const dims = resolveAspectRatioDimensions({
        aspectRatio: effectiveRatio || '1:1',
        width: baseWidth,
        height: baseHeight,
        targetArea,
        bounds: activeProfile.pixelBounds,
        supportedAspectRatios: freeRatioPixelBudget ? null : activeProfile.supportedAspectRatios,
        novelOpusFree,
    });
    if (activeProfile.discreteSizes.length > 0) {
        const snapped = pickClosestDiscreteSize(dims.width, dims.height, activeProfile.discreteSizes);
        if (snapped) {
            return {
                width: snapped.width,
                height: snapped.height,
                aspectRatio: dims.aspectRatio,
                resolutionTier: '',
                constrained: snapped.width !== dims.width || snapped.height !== dims.height || Boolean(dims.constrained),
            };
        }
    }
    return {
        width: dims.width,
        height: dims.height,
        aspectRatio: dims.aspectRatio,
        resolutionTier: '',
        constrained: Boolean(dims.constrained),
    };
}

/**
 * Formats concrete sample dimensions for representative ratios under the current policy.
 */
export function buildRepresentativeRatioPreview(sdSettings = {}, { profile = null, runtimeContext = {}, novelUnlimited = false } = {}) {
    const activeProfile = profile || resolveBackendProfile(sdSettings, runtimeContext);
    if (activeProfile.sizingMode !== 'pixel_budget') {
        return [];
    }
    const candidates = ['1:1', '2:3', '16:9'].filter(r => activeProfile.supportedAspectRatios.includes(r));
    const list = candidates.length > 0 ? candidates : activeProfile.supportedAspectRatios.slice(0, 3);
    return list.map(ratio => {
        const dims = resolveDimensionsForSizing(sdSettings, {
            aspectRatio: ratio,
            profile: activeProfile,
            runtimeContext,
            novelUnlimited,
        });
        return { ratio, width: dims.width, height: dims.height, constrained: dims.constrained };
    });
}

/**
 * Formats a concise status badge for Workbench Image Studio's top bar and overview.
 */
export function formatCompactSizingBadge(sdSettings = {}, runtimeContext = {}) {
    const translate = typeof runtimeContext?.translate === 'function'
        ? runtimeContext.translate
        : (text => String(text ?? ''));
    const source = String(sdSettings?.source || '').trim().toLowerCase();
    const sourceLabel = SOURCE_DISPLAY_NAMES[source] || source || translate('Unconfigured');

    const bucket = sdSettings?.generationPresets;
    const activePreset = Array.isArray(bucket?.presets)
        ? bucket.presets.find(p => p?.id === bucket.currentId)
        : null;
    const presetName = String(activePreset?.name || '').trim();

    const profile = resolveBackendProfile(sdSettings, runtimeContext);
    const state = inferLegacySizingState(sdSettings, profile);

    let sizingLabel = '';
    if (profile.sizingMode === 'pixel_budget') {
        const presetMeta = PIXEL_BUDGET_PRESETS.find(p => p.id === state.sizePreset);
        if (presetMeta) {
            sizingLabel = presetMeta.label;
        } else {
            const w = Math.round(normalizePositiveNumber(sdSettings?.width, 512));
            const h = Math.round(normalizePositiveNumber(sdSettings?.height, 512));
            const mp = ((w * h) / 1_000_000).toFixed(2);
            sizingLabel = `${w}×${h} (${mp} MP)`;
        }
        if (profile.pixelBounds?.constraintCode === 'novel_anlas_guard') {
            const w = Math.round(normalizePositiveNumber(sdSettings?.width, 512));
            const h = Math.round(normalizePositiveNumber(sdSettings?.height, 512));
            const targetArea = Object.hasOwn(PIXEL_BUDGET_AREAS, state.sizePreset)
                ? PIXEL_BUDGET_AREAS[state.sizePreset]
                : (w * h);
            if (targetArea > NOVEL_ANLAS_FREE_MAX_PIXELS) {
                sizingLabel = `${translate('≤1 MP')} (${translate('Anlas Guard')})`;
            }
        }
    } else if (profile.sizingMode === 'resolution_tier') {
        sizingLabel = state.resolutionTier || translate('Auto');
    } else if (profile.sizingMode === 'fixed_square_sizes') {
        const s = state.fixedSquareSize || 1024;
        sizingLabel = `${s}×${s}`;
    } else if (profile.sizingMode === 'aspect_only') {
        sizingLabel = state.defaultAspectRatio || translate('Auto');
    } else {
        sizingLabel = translate('Model default');
    }

    const parts = [presetName, sourceLabel, sizingLabel].filter(Boolean);
    return {
        presetName,
        sourceLabel,
        sizingLabel,
        text: parts.join(' · '),
    };
}

/**
 * Computes exact wire-ready dimensions, aspect ratio, and resolution tier for
 * every frontend image generator across all 26 sources.
 */
export function resolveProviderSizingPayload(sdSettings = {}, extraOptions = {}, runtimeContext = {}) {
    const profile = resolveBackendProfile(sdSettings, runtimeContext);
    const source = String(sdSettings?.source || '').trim().toLowerCase();
    const model = String(sdSettings?.model || '').trim().toLowerCase();

    const hasExplicitDimensions = extraOptions?.width !== undefined && extraOptions?.height !== undefined;
    const rawW = Math.round(normalizePositiveNumber(extraOptions?.width ?? sdSettings?.width, 512));
    const rawH = Math.round(normalizePositiveNumber(extraOptions?.height ?? sdSettings?.height, 512));
    const reqRatio = String(extraOptions?.aspectRatio || '').trim();
    const freeRatioPixelBudget = profile.sizingMode === 'pixel_budget' && profile.discreteSizes.length === 0;

    let effectiveRatio = '';
    if (profile.sizingMode === 'model_controlled') {
        effectiveRatio = '';
    } else if (reqRatio) {
        effectiveRatio = freeRatioPixelBudget
            ? parseAspectRatio(reqRatio).normalized
            : (profile.supportedAspectRatios.length > 0
                ? pickClosestAspectRatio(reqRatio, profile.supportedAspectRatios)
                : parseAspectRatio(reqRatio).normalized);
    } else if (hasExplicitDimensions) {
        effectiveRatio = profile.supportedAspectRatios.length > 0
            ? pickClosestAspectRatio(rawW / rawH, profile.supportedAspectRatios)
            : `${rawW}:${rawH}`;
    } else if (profile.supportedAspectRatios.length > 0) {
        effectiveRatio = resolveDefaultAspectRatio(sdSettings, profile);
    }

    const rawTier = String(extraOptions?.resolutionTier || '').trim().toUpperCase();
    const effectiveTier = profile.sizingMode === 'resolution_tier'
        ? resolveEffectiveResolutionTier({ ...sdSettings, resolution_tier: rawTier || sdSettings?.resolution_tier }, profile)
        : '';

    if (source === 'openai' || (source === 'aimlapi' && isOpenAiGptImageModel(model))) {
        if (/dall-e-2/.test(model)) {
            const side = (rawW <= 512 && rawH <= 512) ? 512 : 1024;
            return {
                width: side,
                height: side,
                aspectRatio: '1:1',
                imageSize: '',
                xaiResolution: '',
                openaiSize: `${side}x${side}`,
                profile,
            };
        }
        if (/sora-2/.test(model)) {
            const landscape = effectiveRatio ? effectiveRatio === '16:9' : (rawW >= rawH);
            const width = landscape ? 1280 : 720;
            const height = landscape ? 720 : 1280;
            return {
                width,
                height,
                aspectRatio: landscape ? '16:9' : '9:16',
                imageSize: '',
                xaiResolution: '',
                openaiSize: `${width}x${height}`,
                profile,
            };
        }
        const isDalle3 = /dall-e-3/.test(model);
        const isGptImg = isOpenAiGptImageModel(model);
        let width = 1024;
        let height = 1024;
        const parsed = effectiveRatio ? parseAspectRatio(effectiveRatio) : { w: rawW, h: rawH };
        const numericRatio = parsed.w / parsed.h;
        if (isDalle3) {
            if (numericRatio < 0.95) height = 1792;
            else if (numericRatio > 1.05) width = 1792;
        } else if (isGptImg) {
            if (numericRatio < 0.95) height = 1536;
            else if (numericRatio > 1.05) width = 1536;
        }
        return {
            width,
            height,
            aspectRatio: effectiveRatio || '1:1',
            imageSize: '',
            xaiResolution: '',
            openaiSize: `${width}x${height}`,
            profile,
        };
    }

    if (profile.sizingMode === 'pixel_budget') {
        if (profile.discreteSizes.length > 0) {
            const snapped = pickClosestDiscreteSize(rawW, rawH, profile.discreteSizes);
            const width = snapped ? snapped.width : rawW;
            const height = snapped ? snapped.height : rawH;
            return {
                width,
                height,
                aspectRatio: effectiveRatio,
                imageSize: '',
                xaiResolution: '',
                openaiSize: `${width}x${height}`,
                profile,
            };
        }
        const bounds = profile.pixelBounds;
        const fitted = bounds
            ? fitDimensionsToBounds(rawW, rawH, bounds)
            : { width: rawW, height: rawH };
        return {
            width: fitted.width,
            height: fitted.height,
            aspectRatio: effectiveRatio,
            imageSize: '',
            xaiResolution: '',
            openaiSize: `${fitted.width}x${fitted.height}`,
            profile,
        };
    }

    if (profile.sizingMode === 'resolution_tier') {
        return {
            width: rawW,
            height: rawH,
            aspectRatio: effectiveRatio,
            imageSize: (source === 'google' || source === 'openrouter') ? effectiveTier : '',
            xaiResolution: source === 'xai' && effectiveTier ? effectiveTier.toLowerCase() : '',
            openaiSize: `${rawW}x${rawH}`,
            profile,
        };
    }

    return {
        width: rawW,
        height: rawH,
        aspectRatio: effectiveRatio,
        imageSize: '',
        xaiResolution: '',
        openaiSize: `${rawW}x${rawH}`,
        profile,
    };
}
